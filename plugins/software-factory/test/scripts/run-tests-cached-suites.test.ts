import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { suiteTaskConfig } from "../../scripts/run-tests-cached-core.js";
import { loadSuites } from "../../src/core/test-suites.js";
import {
  cached,
  HIT,
  MISS,
  miniPackage,
  wrapperArgs,
  wrapperEnv,
} from "../helpers/run-tests-cached-fixture.js";
import { makeTmp } from "../helpers/tmp.js";

describe("run-tests-cached", () => {
  it.skipIf(process.platform === "win32")(
    "lets two exports write one hash concurrently and leaves one readable entry",
    async () => {
      const cache = makeTmp("turbo-cache-");
      const exports = [miniPackage(), miniPackage()];
      const junits = exports.map((_, i) =>
        path.join(makeTmp("junit-"), `junit-${i}.xml`),
      );
      const codes = await Promise.all(
        exports.map(
          (pkg, i) =>
            new Promise<number>((resolve, reject) => {
              const child = spawn(process.execPath, wrapperArgs("fast"), {
                cwd: pkg,
                env: wrapperEnv(cache, junits[i] as string),
                stdio: "ignore",
              });
              child.on("error", reject);
              child.on("close", (code) => resolve(code ?? -1));
            }),
        ),
      );
      expect(codes).toEqual([0, 0]);
      const entries = fs
        .readdirSync(cache)
        .filter((name) => name.endsWith(".tar.zst"));
      expect(entries).toHaveLength(1);

      const third = miniPackage();
      const hit = cached(third, "fast", cache, junits[0] as string);
      expect(hit.code).toBe(0);
      expect(hit.output).toMatch(HIT);
    },
  );

  it.skipIf(process.platform === "win32")(
    "replays only its own suite's log on a cache hit",
    () => {
      const cache = makeTmp("turbo-cache-");
      const pkg = miniPackage();
      const junit = path.join(makeTmp("junit-"), "junit.xml");

      const fastMiss = cached(pkg, "fast", cache, junit);
      expect(fastMiss.code).toBe(0);
      expect(fastMiss.output).toMatch(MISS);
      expect(fs.readFileSync(junit, "utf8")).toContain("test/a.test.ts");

      const otherMiss = cached(pkg, "other", cache, junit);
      expect(otherMiss.code).toBe(0);
      expect(otherMiss.output).toMatch(MISS);
      expect(fs.readFileSync(junit, "utf8")).toContain("test/b.test.ts");
      expect(otherMiss.output).not.toContain("test/a.test.ts");

      const otherHit = cached(pkg, "other", cache, junit);
      expect(otherHit.code).toBe(0);
      expect(otherHit.output).toMatch(HIT);
      expect(fs.readFileSync(junit, "utf8")).toContain("test/b.test.ts");

      const fastHit = cached(pkg, "fast", cache, junit);
      expect(fastHit.code).toBe(0);
      expect(fastHit.output).toMatch(HIT);
      expect(fs.readFileSync(junit, "utf8")).toContain("test/a.test.ts");
      expect(fastHit.output).not.toContain("test/b.test.ts");
    },
  );

  it.skipIf(process.platform === "win32")(
    "keys different suites apart through inputs alone, with no env discrimination",
    () => {
      // The shared inputs cover the whole test tree, so the suite files alone
      // cannot tell two suites apart; dropping env and equalizing outputs
      // removes every other discriminator. The remaining key must still
      // differ, or one suite can replay the other's log.
      const cache = makeTmp("turbo-cache-");
      const pkg = miniPackage();
      const junit = path.join(makeTmp("junit-"), "junit.xml");
      for (const suite of ["fast", "other"]) {
        expect(cached(pkg, suite, cache, junit).code).toBe(0);
        expect(fs.existsSync(path.join(pkg, ".cache", "suite"))).toBe(false);
        expect(fs.existsSync(path.join(pkg, ".cache"))).toBe(false);
      }
      const suites = loadSuites(pkg);
      const hashes = ["fast", "other"].map((suite) => {
        const workDir = path.join(pkg, ".cache/suite");
        fs.mkdirSync(workDir, { recursive: true });
        const suiteFiles =
          suites.find((entry) => entry.name === suite)?.files ?? [];
        const config = suiteTaskConfig(".cache/suite", suite, suiteFiles);
        fs.writeFileSync(
          path.join(workDir, `${suite}.turbo.json`),
          JSON.stringify(config),
        );
        config.tasks.suite.env = [];
        config.tasks.suite.outputs = [".cache/suite/shared.xml"];
        const flat = path.join(workDir, `${suite}.flat.json`);
        fs.writeFileSync(flat, JSON.stringify(config));
        const dry = spawnSync(
          path.join(pkg, "node_modules", ".bin", "turbo"),
          [
            "run",
            "suite",
            "--root-turbo-json",
            flat,
            "--cache-dir",
            cache,
            "--env-mode=loose",
            "--ui=stream",
            "--log-prefix=none",
            "--dry-run=json",
          ],
          {
            cwd: pkg,
            encoding: "utf8",
            env: {
              ...process.env,
              FACTORY_SUITE: "fast",
              FACTORY_SKIP_KEY: "[]",
            },
          },
        );
        const parsed = JSON.parse(dry.stdout as string) as {
          tasks: { hash: string }[];
        };
        return parsed.tasks[0]?.hash;
      });
      expect(hashes[0]).toBeDefined();
      expect(hashes[0]).not.toBe(hashes[1]);
    },
  );

  it("removes .cache/suite and .cache when setup fails after creating the turbo config", () => {
    const cacheDirParent = makeTmp("turbo-cache-file-");
    const cacheFile = path.join(cacheDirParent, "not-a-dir");
    fs.writeFileSync(cacheFile, "file");
    const pkg = miniPackage();
    const junit = path.join(makeTmp("junit-"), "junit.xml");

    const run = cached(pkg, "fast", cacheFile, junit);
    expect(run.code).toBe(126);
    expect(run.output).toContain("setting up scratch and cache directories");
    expect(fs.existsSync(path.join(pkg, ".cache", "suite"))).toBe(false);
    expect(fs.existsSync(path.join(pkg, ".cache"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "removes .cache/suite and .cache when killed by SIGTERM",
    async () => {
      let cache: string | undefined;
      let pkg: string | undefined;
      let junitDir: string | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let child: ReturnType<typeof spawn> | undefined;
      try {
        cache = makeTmp("turbo-cache-");
        pkg = miniPackage();
        junitDir = makeTmp("junit-");
        const junit = path.join(junitDir, "junit.xml");
        fs.appendFileSync(
          path.join(pkg, "test", "a.test.ts"),
          "\nawait new Promise(() => {});\n",
        );

        const running = spawn(process.execPath, wrapperArgs("fast"), {
          cwd: pkg,
          env: wrapperEnv(cache, junit),
          detached: true,
          stdio: "ignore",
        });
        child = running;
        let spawnError: Error | undefined;
        const closed = new Promise<number>((resolve) => {
          running.on("error", (error) => {
            spawnError = error;
            resolve(-1);
          });
          running.on("close", (code) => resolve(code ?? -1));
        });
        const signalGroup = (signal: NodeJS.Signals) => {
          if (running.pid !== undefined) {
            try {
              process.kill(-running.pid, signal);
            } catch {
              // already exited
            }
          }
        };
        const terminate = async () => {
          signalGroup("SIGTERM");
          killTimer = setTimeout(() => signalGroup("SIGKILL"), 500);
          await closed;
          if (killTimer !== undefined) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
        };

        const config = path.join(pkg, ".cache", "suite", "fast.turbo.json");
        const deadline = Date.now() + 30_000;
        while (!fs.existsSync(config)) {
          const exitedEarly =
            spawnError !== undefined ||
            running.exitCode !== null ||
            running.signalCode !== null;
          const timedOut = Date.now() > deadline;
          if (exitedEarly || timedOut) {
            await terminate();
            if (spawnError !== undefined) throw spawnError;
            throw new Error(
              exitedEarly
                ? `child exited early before .cache/suite/fast.turbo.json existed (code=${running.exitCode}, signal=${running.signalCode})`
                : "timed out waiting for .cache/suite/fast.turbo.json",
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }

        await terminate();

        const suiteDir = path.join(pkg, ".cache", "suite");
        const cacheDir = path.join(pkg, ".cache");
        const goneDeadline = Date.now() + 500;
        while (fs.existsSync(suiteDir) && Date.now() < goneDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(fs.existsSync(suiteDir)).toBe(false);
        expect(fs.existsSync(cacheDir)).toBe(false);
      } finally {
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (child?.pid !== undefined) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // already exited
          }
        }
        for (const dir of [pkg, cache, junitDir]) {
          if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        }
      }
    },
  );
});
