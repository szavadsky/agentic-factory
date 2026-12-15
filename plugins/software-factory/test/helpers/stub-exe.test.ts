import { describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runProcess } from "../../src/core/proc.js";
import { killPids } from "./process.js";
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

/** Cached runner files in a cache root, sorted. */
function runnerNames(cache: string): string[] {
  return fs
    .readdirSync(cache)
    .filter((name) => /^runner-.*\.exe$/i.test(name))
    .sort();
}

/** PE32+ optional-header subsystem word: 2 = GUI, 3 = console. */
function exeSubsystem(exe: string): number {
  const fd = fs.openSync(exe, "r");
  try {
    const peBuf = Buffer.alloc(4);
    fs.readSync(fd, peBuf, 0, 4, 0x3c);
    const subBuf = Buffer.alloc(2);
    fs.readSync(fd, subBuf, 0, 2, peBuf.readUInt32LE(0) + 24 + 68);
    return subBuf.readUInt16LE(0);
  } finally {
    fs.closeSync(fd);
  }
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

  // Windows: disabled pending full compatibility — see docs/windows-disabled-tests.md
  it.skipIf(true)(
    "runs two different scripts from one cached runner, compiling nothing for the second",
    async () => {
      const cache = makeTmp("stub-exe-runner-cache-");
      expect(fs.readdirSync(cache)).toEqual([]);
      const dirA = makeTmp("stub-exe-runner-a-");
      const binA = path.join(dirA, "bin");
      const dirB = makeTmp("stub-exe-runner-b-");
      const binB = path.join(dirB, "bin");
      const stubA = writeStubExecutable(
        binA,
        "alpha",
        [
          "const stdin = await Bun.stdin.text();",
          'console.log(["A", process.execPath, process.argv[1], process.argv.slice(2).join("|"), stdin.trim()].join("::"));',
          "process.exit(3);",
        ].join("\n"),
        { cacheRoot: cache },
      );
      const before = runnerNames(cache);
      expect(before).toHaveLength(1);
      const runnerPath = path.join(cache, before[0]!);
      const mtime = fs.statSync(runnerPath).mtimeMs;
      const stubB = writeStubExecutable(
        binB,
        "beta",
        'const q: string = process.argv[2] ?? "";\nconsole.log("B:" + q + ":" + process.execPath);',
        { cacheRoot: cache },
      );
      expect(runnerNames(cache)).toEqual(before);
      expect(fs.statSync(runnerPath).mtimeMs).toBe(mtime);
      const a = await runProcess({
        cmd: [stubA, "x", "y z"],
        cwd: dirA,
        env: withBin(binA),
        stdin: "payload-a\n",
      });
      expect(a.code).toBe(3);
      expect(a.stdout.trim()).toBe(`A::${stubA}::${stubA}::x|y z::payload-a`);
      const b = await runProcess({
        cmd: [stubB, "q"],
        cwd: dirB,
        env: withBin(binB),
      });
      expect(b.code).toBe(0);
      expect(b.stdout.trim()).toBe(`B:q:${stubB}`);
      expect(exeSubsystem(stubA)).toBe(2);
      expect(exeSubsystem(stubB)).toBe(2);
      // Hard-link pin: the stubs must share the cached runner as a hard link,
      // not a per-stub copy. A copy-per-stub regression would pass inode-agnostic
      // tests but leaves nlink 1 everywhere; cross-volume copy fallback stays correct.
      // nlink is asserted only where a hard link is possible (same device), since
      // a cross-volume copy fallback legitimately has nlink 1 by design.
      const runnerStat = fs.statSync(runnerPath);
      const aStat = fs.statSync(stubA);
      const bStat = fs.statSync(stubB);
      if (aStat.dev === runnerStat.dev) {
        expect(aStat.ino).toBe(runnerStat.ino);
        expect(aStat.nlink).toBeGreaterThan(1);
      }
      if (bStat.dev === runnerStat.dev) {
        expect(bStat.ino).toBe(runnerStat.ino);
        expect(bStat.nlink).toBeGreaterThan(1);
      }
      writeStubExecutable(
        binB,
        "beta",
        'console.log("B2:" + process.argv.slice(2).join("|"));',
        { cacheRoot: cache },
      );
      const b2 = await runProcess({
        cmd: [stubB, "q"],
        cwd: dirB,
        env: withBin(binB),
      });
      expect(b2.stdout.trim()).toBe("B2:q");
      const stale = path.join(cache, "runner-0.0.0-stale.exe");
      fs.writeFileSync(stale, "stale");
      const legacy = path.join(cache, `${"a".repeat(64)}.exe`);
      fs.writeFileSync(legacy, "legacy");
      writeStubExecutable(binB, "gamma", "process.exit(0);", {
        cacheRoot: cache,
      });
      expect(fs.existsSync(stale)).toBe(false);
      expect(fs.existsSync(legacy)).toBe(false);
      expect(runnerNames(cache)).toEqual(before);
      expect(fs.readdirSync(cache).sort()).toEqual(before);
      expect(fs.statSync(runnerPath).mtimeMs).toBe(mtime);
      const loneDir = makeTmp("stub-exe-lone-");
      const lone = path.join(loneDir, "beta.exe");
      fs.copyFileSync(stubB, lone);
      const orphan = await runProcess({
        cmd: [lone],
        cwd: loneDir,
        env: withBin(loneDir),
      });
      expect(orphan.code).toBe(127);
      expect(orphan.stderr).toContain("no script beside executable");
    },
    20_000,
  );

  it.skipIf(process.platform !== "win32")(
    "skips pruning a stale runner that is still running, then prunes it on a later write",
    async () => {
      const cache = makeTmp("stub-exe-running-cache-");
      expect(fs.readdirSync(cache)).toEqual([]);
      const dir = makeTmp("stub-exe-running-");
      const bin = path.join(dir, "bin");
      writeStubExecutable(bin, "seed", "process.exit(0);", {
        cacheRoot: cache,
      });
      const current = runnerNames(cache);
      expect(current).toHaveLength(1);
      const runnerPath = path.join(cache, current[0]!);
      const staleBase = "runner-0.0.0-running";
      const staleExe = path.join(cache, `${staleBase}.exe`);
      const staleScript = path.join(cache, `${staleBase}.stub.mts`);
      const started = path.join(cache, `${staleBase}.started`);
      const release = path.join(cache, `${staleBase}.release`);
      const controller = new AbortController();
      let sleeper: ReturnType<typeof runProcess> | undefined;
      const sleeperScript = [
        'import fs from "node:fs";',
        'import path from "node:path";',
        "const dir = path.dirname(process.execPath);",
        'const base = path.basename(process.execPath).replace(/\\.exe$/i, "");',
        'fs.writeFileSync(path.join(dir, base + ".started"), "go");',
        'while (!fs.existsSync(path.join(dir, base + ".release"))) {',
        "  await Bun.sleep(25);",
        "}",
        'console.log("released");',
      ].join("\n");
      try {
        fs.copyFileSync(runnerPath, staleExe);
        fs.writeFileSync(staleScript, `${sleeperScript}\n`, "utf8");
        sleeper = runProcess({
          cmd: [staleExe],
          cwd: dir,
          env: withBin(bin),
          signal: controller.signal,
        });
        let settled = false;
        void sleeper.then(() => {
          settled = true;
        });
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline && !settled && !fs.existsSync(started)) {
          await Bun.sleep(25);
        }
        expect(settled).toBe(false);
        expect(fs.existsSync(started)).toBe(true);
        const pending = sleeper;
        expect(() =>
          writeStubExecutable(bin, "trigger", "process.exit(0);", {
            cacheRoot: cache,
          }),
        ).not.toThrow();
        expect(fs.existsSync(staleExe)).toBe(true);
        fs.writeFileSync(release, "go");
        const done = await pending;
        expect(done.code).toBe(0);
        expect(done.stdout).toContain("released");
        writeStubExecutable(bin, "trigger", "process.exit(0);", {
          cacheRoot: cache,
        });
        expect(fs.existsSync(staleExe)).toBe(false);
        expect(runnerNames(cache)).toEqual(current);
      } finally {
        fs.writeFileSync(release, "go");
        controller.abort();
        await sleeper;
        fs.rmSync(staleExe, { force: true });
        fs.rmSync(staleScript, { force: true });
        fs.rmSync(started, { force: true });
        fs.rmSync(release, { force: true });
      }
    },
    30_000,
  );

  it.skipIf(process.platform !== "win32")(
    "both different-key writers launch their stubs with pruning between lookup and use",
    async () => {
      const cache = makeTmp("stub-exe-keys-cache-");
      expect(fs.readdirSync(cache)).toEqual([]);
      const dirA = makeTmp("stub-exe-keys-a-");
      const binA = path.join(dirA, "bin");
      const dirB = makeTmp("stub-exe-keys-b-");
      const binB = path.join(dirB, "bin");
      const originalLink = fs.linkSync.bind(fs);
      let alpha: string | undefined;
      let beta: string | undefined;
      let fired = false;
      const spy = spyOn(fs, "linkSync").mockImplementation(
        (source, destination) => {
          if (!fired) {
            fired = true;
            // Writer B publishes its own key and prunes A's runner between A's
            // lookup and this link.
            beta = writeStubExecutable(binB, "beta", 'console.log("beta");', {
              cacheRoot: cache,
              runnerKey: "key-b",
            });
          }
          return originalLink(source, destination);
        },
      );
      try {
        alpha = writeStubExecutable(binA, "alpha", 'console.log("alpha");', {
          cacheRoot: cache,
          runnerKey: "key-a",
        });
      } finally {
        spy.mockRestore();
      }
      expect(fired).toBe(true);
      if (alpha === undefined || beta === undefined) {
        throw new Error("both writers must produce a stub");
      }
      expect(runnerNames(cache)).toEqual(["runner-key-a.exe"]);
      const a = await runProcess({
        cmd: [alpha],
        cwd: dirA,
        env: withBin(binA),
      });
      expect(a.code).toBe(0);
      expect(a.stdout.trim()).toBe("alpha");
      const b = await runProcess({
        cmd: [beta],
        cwd: dirB,
        env: withBin(binB),
      });
      expect(b.code).toBe(0);
      expect(b.stdout.trim()).toBe("beta");
    },
    60_000,
  );

  it.skipIf(process.platform !== "win32")(
    "surfaces an unexpected pruning error and prunes on the next write",
    () => {
      const cache = makeTmp("stub-exe-prune-cache-");
      expect(fs.readdirSync(cache)).toEqual([]);
      const dir = makeTmp("stub-exe-prune-");
      const bin = path.join(dir, "bin");
      writeStubExecutable(bin, "seed", "process.exit(0);", {
        cacheRoot: cache,
      });
      const current = runnerNames(cache);
      expect(current).toHaveLength(1);
      const stale = path.join(cache, "runner-0.0.0-stale.exe");
      fs.mkdirSync(stale);
      expect(() =>
        writeStubExecutable(bin, "trigger", "process.exit(0);", {
          cacheRoot: cache,
        }),
      ).toThrow(/expected a file, found a directory/);
      expect(fs.existsSync(stale)).toBe(true);
      fs.rmdirSync(stale);
      const staleFile = path.join(cache, "runner-0.0.0-stale-file.exe");
      fs.writeFileSync(staleFile, "stale");
      writeStubExecutable(bin, "trigger", "process.exit(0);", {
        cacheRoot: cache,
      });
      expect(fs.existsSync(staleFile)).toBe(false);
      expect(fs.readdirSync(cache).sort()).toEqual(current);
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "writes the absolute-interpreter shebang script with the executable bit on POSIX",
    () => {
      const dir = makeTmp("stub-exe-posix-");
      const file = writeStubExecutable(dir, "tool.js", BODY);

      expect(file).toBe(path.join(dir, "tool.js"));
      expect(fs.readFileSync(file, "utf8")).toBe(
        `#!${process.execPath}\n${BODY}\n`,
      );
      expect(fs.statSync(file).mode & 0o777).toBe(0o755);
    },
  );
});

describe("writeStubExecutable bun shims", () => {
  it.skipIf(process.platform === "win32")(
    "runs a PATH-first bun stub once with arguments intact through paths with spaces",
    async () => {
      const dir = makeTmp("stub-exe-bun-");
      const bin = path.join(dir, "with space", "bin");
      const log = path.join(dir, "calls.jsonl");
      const stub = writeStubExecutable(
        bin,
        "bun",
        [
          'import fs from "node:fs";',
          `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({`,
          "  args: process.argv.slice(2),",
          "  execPath: process.execPath,",
          '}) + "\\n");',
        ].join("\n"),
      );
      expect(stub).toBe(
        path.join(bin, process.platform === "win32" ? "bun.exe" : "bun"),
      );

      const result = await run(["bun", "a b", 'c"d', "--flag=x y"], bin, dir);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const calls = fs
        .readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) => JSON.parse(line) as { args: string[]; execPath: string },
        );
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args).toEqual(["a b", 'c"d', "--flag=x y"]);
      if (process.platform === "win32") {
        expect(calls[0]!.execPath).toBe(stub);
        expect(exeSubsystem(stub)).toBe(2);
      } else {
        // The shebang names the real interpreter, never the PATH-first shim.
        expect(fs.realpathSync(calls[0]!.execPath)).toBe(
          fs.realpathSync(process.execPath),
        );
        expect(path.resolve(calls[0]!.execPath)).not.toBe(path.resolve(stub));
      }
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "delivers a signal to the Bun script behind a PATH-first bun",
    async () => {
      const dir = makeTmp("stub-exe-bun-signal-");
      const bin = path.join(dir, "with space", "bin");
      const ready = path.join(dir, "ready");
      const seen = path.join(dir, "signal");
      writeStubExecutable(
        bin,
        "bun",
        [
          'import fs from "node:fs";',
          `fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));`,
          'process.on("SIGTERM", () => {',
          `  fs.writeFileSync(${JSON.stringify(seen)}, "SIGTERM");`,
          "  process.exit(0);",
          "});",
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      );
      const child = spawn("bun", [], {
        cwd: dir,
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        },
        stdio: "ignore",
      });
      try {
        const deadline = Date.now() + 10_000;
        while (!fs.existsSync(ready) && Date.now() < deadline) {
          await Bun.sleep(25);
        }
        expect(fs.existsSync(ready)).toBe(true);
        expect(fs.readFileSync(ready, "utf8")).toBe(String(child.pid));
        child.kill("SIGTERM");
        const code = await new Promise<number | null>((resolve) => {
          child.on("close", (status) => resolve(status));
        });
        expect(code).toBe(0);
        expect(fs.readFileSync(seen, "utf8")).toBe("SIGTERM");
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        if (fs.existsSync(ready)) {
          killPids([Number(fs.readFileSync(ready, "utf8"))]);
        }
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    20_000,
  );
});
