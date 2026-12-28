import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hostOs } from "../../src/core/os/index.js";
import {
  SCRATCH_OWNER_FILE,
  type ScratchOwner,
} from "../../src/core/scratch-owner.js";
import { sweepStaleScratch } from "../../scripts/run-tests-scratch.js";
import { currentLaunchId, newSeamId } from "../../src/core/seam-marker.js";
import {
  reapGateProcesses,
  trackSeamGroup,
} from "../../src/core/seam-processes.js";
import { writeBunShim } from "../helpers/bun-shim.js";
import { linkDir } from "../helpers/dir-link.js";
import {
  killPids,
  readPids,
  waitDead,
  waitForPids,
} from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

const PACKAGE_DIR = path.resolve(import.meta.dir, "../..");
const RUNNER = path.join(PACKAGE_DIR, "scripts/run-tests.ts");
const OS_INDEX = path.join(PACKAGE_DIR, "src/core/os/index.ts");

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    "FACTORY_JUNIT_PATH",
    "FACTORY_FLAKE_PATH",
    "FACTORY_GATE_CPUS",
    "FACTORY_TEST_SLOT_HELD",
    "FACTORY_TEST_SLOT_RUNNER",
    "FACTORY_SEAM",
    "FACTORY_RUN_WAITS_PATH",
    "FACTORY_RUN_BUDGET",
    "FACTORY_TIMEOUT_ATTEMPTS",
  ]) {
    delete env[name];
  }
  return { ...env, ...extra };
}

describe("tests gate sweep ownership", () => {
  it.skipIf(process.platform === "win32")(
    "reaps a reparented setsid survivor before retry and spares an outer gate sibling",
    async () => {
      const dir = makeTmp("run-tests-sweep-");
      const pidsFile = path.join(dir, "survivors.pids");
      const overlapFile = path.join(dir, "overlap.log");
      const log = path.join(dir, "calls.log");
      const gateSeam = newSeamId();
      const marker = `${currentLaunchId()}:${gateSeam}`;
      const sibling = spawn("sleep", ["300"], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, FACTORY_SEAM: marker },
      });
      sibling.unref();
      try {
        writeBunShim(dir);
        const result = spawnSync(process.execPath, [RUNNER, "fake.test.ts"], {
          cwd: dir,
          encoding: "utf8",
          env: cleanEnv({
            PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
            FACTORY_JUNIT_PATH: path.join(dir, "junit.xml"),
            FACTORY_SEAM: marker,
            FACTORY_TEST_SLOT_HELD: "1",
            SHIM_LOG: log,
            SHIM_LINGER: pidsFile,
            SHIM_SETSID: "1",
            SHIM_OVERLAP: overlapFile,
          }),
        });
        expect(result.status).toBe(0);
        expect(`${result.stdout ?? ""}${result.stderr ?? ""}`).toContain(
          "re-running 1 timed-out case(s) (attempt 2/3)",
        );
        const pids = readPids(pidsFile);
        expect(pids).toHaveLength(2);
        const overlap = fs.existsSync(overlapFile)
          ? fs.readFileSync(overlapFile, "utf8")
          : "";
        expect(overlap).toBe("");
        expect(await waitDead(pids)).toEqual([]);
        expect(hostOs().isProcessAlive(sibling.pid as number)).toBe(true);
      } finally {
        if (sibling.pid !== undefined) {
          hostOs().killGroup(sibling.pid, "SIGKILL");
        }
        killPids(readPids(pidsFile));
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "leaves an interrupted runner's sweep descendant recoverable by its outer gate",
    async () => {
      const dir = makeTmp("run-tests-interrupt-");
      writeBunShim(dir);
      const pidsFile = path.join(dir, "survivors.pids");
      const log = path.join(dir, "calls.log");
      const gateSeam = newSeamId();
      const marker = `${currentLaunchId()}:${gateSeam}`;
      const runner = spawn(process.execPath, [RUNNER, "fake.test.ts"], {
        cwd: dir,
        stdio: "ignore",
        env: cleanEnv({
          PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
          FACTORY_JUNIT_PATH: path.join(dir, "junit.xml"),
          FACTORY_SEAM: marker,
          FACTORY_TEST_SLOT_HELD: "1",
          SHIM_LOG: log,
          SHIM_LINGER: pidsFile,
          SHIM_SETSID: "1",
          SHIM_HOLD: "1",
        }),
      });
      let release: (() => void) | undefined;
      let pids: number[] = [];
      try {
        const [survivor] = await waitForPids(pidsFile);
        if (survivor === undefined) throw new Error("no survivor recorded");
        pids = [survivor];
        if (runner.pid === undefined) throw new Error("runner has no pid");
        release = trackSeamGroup(dir, runner.pid, gateSeam);
        expect(hostOs().isProcessAlive(survivor)).toBe(true);
        const closed = new Promise<void>((resolve) => {
          runner.once("close", () => resolve());
        });
        runner.kill("SIGKILL");
        await closed;
        expect(hostOs().isProcessAlive(survivor)).toBe(true);

        await reapGateProcesses(dir);
        expect(await waitDead([survivor])).toEqual([]);
      } finally {
        release?.();
        try {
          runner.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        killPids(pids);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("blocks retry as infra when the sweep settlement cannot read the process table", () => {
    const dir = makeTmp("run-tests-unverified-");
    try {
      writeBunShim(dir);
      const log = path.join(dir, "calls.log");
      const script = [
        `import { hostOs } from ${JSON.stringify(pathToFileURL(OS_INDEX).href)};`,
        "hostOs().processes = () => undefined;",
        `process.argv = [process.execPath, ${JSON.stringify(RUNNER)}, "fake.test.ts"];`,
        `await import(${JSON.stringify(pathToFileURL(RUNNER).href)});`,
      ].join("\n");
      const result = spawnSync(process.execPath, ["-e", script], {
        cwd: dir,
        encoding: "utf8",
        env: cleanEnv({
          PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
          FACTORY_JUNIT_PATH: path.join(dir, "junit.xml"),
          FACTORY_TEST_SLOT_HELD: "1",
          SHIM_LOG: log,
        }),
      });
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      expect(result.status).toBe(126);
      expect(output).toContain("sweep settlement unresolved");
      expect(output).toContain("seam cleanup unresolved");
      expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "keeps an inner runner infra exit as infra through the cached wrapper",
    () => {
      const dir = makeTmp("run-tests-cached-infra-");
      const pkg = path.join(dir, "pkg");
      const junit = path.join(dir, "junit.xml");
      try {
        fs.mkdirSync(pkg, { recursive: true });
        fs.cpSync(
          path.join(PACKAGE_DIR, "scripts"),
          path.join(pkg, "scripts"),
          { recursive: true },
        );
        linkDir(path.join(PACKAGE_DIR, "src"), path.join(pkg, "src"));
        for (const file of ["package.json", "bun.lock"]) {
          fs.copyFileSync(path.join(PACKAGE_DIR, file), path.join(pkg, file));
        }
        fs.mkdirSync(path.join(pkg, "node_modules", ".bin"), {
          recursive: true,
        });
        for (const entry of fs.readdirSync(
          path.join(PACKAGE_DIR, "node_modules"),
        )) {
          if (entry === ".bin") continue;
          const source = path.join(PACKAGE_DIR, "node_modules", entry);
          if (!fs.statSync(source).isDirectory()) continue;
          linkDir(source, path.join(pkg, "node_modules", entry));
        }
        const turbo = path.join(pkg, "node_modules", ".bin", "turbo");
        fs.writeFileSync(turbo, "#!/bin/sh\nexit 126\n", { mode: 0o755 });
        fs.mkdirSync(path.join(pkg, "config"), { recursive: true });
        fs.writeFileSync(
          path.join(pkg, "config", "test-suites.json"),
          JSON.stringify({
            suites: [
              {
                name: "fast",
                description: "fast",
                files: ["test/a.test.ts"],
              },
            ],
          }),
        );
        fs.mkdirSync(path.join(pkg, "test"), { recursive: true });
        fs.writeFileSync(path.join(pkg, "test", "a.test.ts"), "// fixture\n");

        const result = spawnSync(
          process.execPath,
          [path.join(pkg, "scripts", "run-tests-cached.ts"), "--suite", "fast"],
          {
            cwd: pkg,
            encoding: "utf8",
            env: cleanEnv({
              TURBO_CACHE_DIR: path.join(dir, "turbo-cache"),
              FACTORY_JUNIT_PATH: junit,
              FACTORY_TEST_SLOT_HELD: "1",
            }),
          },
        );
        expect(result.status).toBe(126);
        expect(fs.existsSync(junit)).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("sweepStaleScratch sweeps both native temp root and a git-nested TMPDIR", () => {
    const dir = makeTmp("run-tests-sweep-roots-");
    const repo = path.join(dir, "repo");
    const worktreeTmp = path.join(repo, ".cache", "gate");
    const nativeRoot = hostOs().nativeTempRoot();
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(worktreeTmp, { recursive: true });
    fs.mkdirSync(nativeRoot, { recursive: true });
    const exited = spawnSync(process.execPath, ["-e", ""]);
    const owner: ScratchOwner = {
      pid: exited.pid as number,
      start: "dead-token",
    };
    const plantIn = (base: string, name: string): string => {
      const target = path.join(base, name);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(
        path.join(target, SCRATCH_OWNER_FILE),
        JSON.stringify(owner),
      );
      const stamp = new Date(Date.now() - 48 * 60 * 60 * 1000);
      fs.utimesSync(target, stamp, stamp);
      return target;
    };
    const inWorktree = plantIn(worktreeTmp, "abandoned-in-worktree");
    const inNative = plantIn(
      nativeRoot,
      `factory-tests-native-sweep-${process.pid}-${Date.now()}`,
    );
    const savedTmpdir = process.env.TMPDIR;
    try {
      process.env.TMPDIR = worktreeTmp;
      sweepStaleScratch();
      expect(fs.existsSync(inWorktree)).toBe(false);
      if (process.platform !== "win32") {
        expect(fs.existsSync(inNative)).toBe(false);
      }
    } finally {
      if (savedTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmpdir;
      fs.rmSync(inNative, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
