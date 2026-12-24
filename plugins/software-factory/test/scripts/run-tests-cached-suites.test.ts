import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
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
      }
      const hashes = ["fast", "other"].map((suite) => {
        const configPath = path.join(
          pkg,
          ".cache/suite",
          `${suite}.turbo.json`,
        );
        const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
          tasks: { suite: { env: string[]; outputs: string[] } };
        };
        config.tasks.suite.env = [];
        config.tasks.suite.outputs = [".cache/suite/shared.xml"];
        const flat = path.join(pkg, ".cache/suite", `${suite}.flat.json`);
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
});
