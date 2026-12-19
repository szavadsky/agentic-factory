import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  cacheState,
  reportedWorkers,
  suiteInputs,
  suiteTimeoutSecFromGateDeadline,
} from "../../scripts/run-tests-cached-core.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import { purgeStaleEntries } from "../../scripts/turbo-cache.js";
import {
  HIT,
  MISS,
  cached,
  manifestSuites,
  miniPackage,
  wrapperArgs,
  wrapperEnv,
} from "../helpers/run-tests-cached-fixture.js";
import { makeTmp, makeTmpPath } from "../helpers/tmp.js";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("run-tests-cached", () => {
  it.skipIf(process.platform === "win32")(
    "replays an unchanged suite from the cache on another export and records hit and miss conditions",
    () => {
      const cache = makeTmp("turbo-cache-");
      const first = miniPackage();
      const second = miniPackage();
      const junit = path.join(makeTmp("junit-"), "out", "junit.xml");
      const conditions = path.join(makeTmp("conditions-"), "run.json");

      const miss = cached(first, "fast", cache, junit, conditions);
      expect(miss.code).toBe(0);
      expect(miss.output).toMatch(MISS);
      const missReport = fs.readFileSync(junit, "utf8");
      expect(missReport).toContain("<testcase");
      const missConditions = JSON.parse(fs.readFileSync(conditions, "utf8"));
      expect(missConditions).toMatchObject({ cache: "miss", suite: "fast" });
      expect(missConditions.workers).toBeGreaterThan(0);
      fs.rmSync(junit);

      const hitStart = performance.now();
      const hit = cached(second, "fast", cache, junit, conditions);
      expect(performance.now() - hitStart).toBeLessThan(10_000);
      expect(hit.code).toBe(0);
      expect(hit.output).toMatch(HIT);
      expect(fs.readFileSync(junit, "utf8")).toBe(missReport);
      expect(JSON.parse(fs.readFileSync(conditions, "utf8"))).toEqual({
        ...missConditions,
        cache: "hit",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "takes no host test slot for a cache hit but takes one for a miss",
    () => {
      const cache = makeTmp("turbo-cache-");
      const first = miniPackage();
      const second = miniPackage();
      const junit = path.join(makeTmp("junit-"), "out", "junit.xml");
      const slotDir = path.join(makeTmp("slots-"), "pool");

      const miss = cached(first, "fast", cache, junit, undefined, slotDir);
      expect(miss.output).toMatch(MISS);
      expect(fs.existsSync(slotDir)).toBe(true);
      fs.rmSync(slotDir, { recursive: true });

      const hit = cached(second, "fast", cache, junit, undefined, slotDir);
      expect(hit.code).toBe(0);
      expect(hit.output).toMatch(HIT);
      expect(fs.existsSync(slotDir)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "misses after an edit to a test helper no suite imports",
    () => {
      const cache = makeTmp("turbo-cache-");
      const pkg = miniPackage();
      const helper = path.join(pkg, "test", "helpers", "unimported.ts");
      fs.mkdirSync(path.dirname(helper), { recursive: true });
      fs.writeFileSync(helper, "export const helper = 1;\n");
      const junit = path.join(makeTmp("junit-"), "junit.xml");

      expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
      expect(cached(pkg, "fast", cache, junit).output).toMatch(HIT);

      fs.writeFileSync(helper, "export const helper = 2;\n");
      const edited = cached(pkg, "fast", cache, junit);
      expect(edited.code).toBe(0);
      expect(edited.output).toMatch(MISS);
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails a suite whose JUnit report covers fewer files than its manifest",
    () => {
      // An empty test file still counts as a suite manifest entry, but bun
      // writes no testsuite for it, so the report names one of the two files.
      const cache = makeTmp("turbo-cache-");
      const pkg = miniPackage();
      fs.writeFileSync(path.join(pkg, "test", "empty.test.ts"), "");
      fs.writeFileSync(
        path.join(pkg, "config", "test-suites.json"),
        JSON.stringify({
          suites: [
            {
              name: "fast",
              description: "fast behaviour",
              files: ["test/a.test.ts", "test/empty.test.ts"],
            },
            {
              name: "other",
              description: "other behaviour",
              files: ["test/b.test.ts"],
            },
          ],
        }),
      );
      const junit = path.join(makeTmp("junit-"), "junit.xml");
      const result = cached(pkg, "fast", cache, junit);
      expect(result.code).toBe(1);
      expect(result.output).toContain(
        "tests gate: short file set: 1 of 2 files for suite fast",
      );
    },
  );

  it("keys every suite on src, scripts, test, and prompt inputs", () => {
    // The cache round-trips above pin the hit/miss behavior itself; what
    // remains here is the invariant behind each miss: editing any file the
    // globs cover changes every suite's hash. An unrelated src file and an
    // imported src file are both covered by src/**; another suite's test
    // file and a test helper — imported or not — by test/**/*.ts and
    // test/**; a script the runner never imports by scripts/**; and
    // prompts/shared.md by prompts/**.
    const suites = manifestSuites();
    for (const suite of suites) {
      const inputs = suiteInputs(suite.files);
      for (const input of [
        ...suite.files,
        "src/**",
        "scripts/**",
        "bin/**",
        "test/**/*.ts",
        "test/**",
        "prompts/**",
        "config/**",
        "package.json",
        "bun.lock",
        "!.turbo/**",
        "!.suite-junit/**",
      ]) {
        expect(inputs).toContain(input);
      }
    }
  });

  it("parses the cache outcome and worker count from runner output", () => {
    expect(cacheState("suite: turbo run suite --cache miss, executing")).toBe(
      "miss",
    );
    expect(
      cacheState("suite: turbo run suite --cache hit, replaying logs"),
    ).toBe("hit");
    expect(cacheState("suite: turbo run suite")).toBe("unknown");
    expect(reportedWorkers("bun run-tests.ts --parallel=4")).toBe(4);
    expect(reportedWorkers("bun run-tests.ts")).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "never caches a red run and still delivers its report",
    () => {
      const cache = makeTmp("turbo-cache-");
      const pkg = miniPackage();
      fs.writeFileSync(
        path.join(pkg, "src/dep.ts"),
        "export const value = 2;\n",
      );
      const junit = path.join(makeTmp("junit-"), "junit.xml");
      for (let attempt = 0; attempt < 2; attempt++) {
        const red = cached(pkg, "fast", cache, junit);
        expect(red.code).toBe(1);
        expect(red.output).toMatch(MISS);
        expect(fs.readFileSync(junit, "utf8")).toContain("<failure");
      }
    },
  );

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

  it("names the known suites for an unknown suite", () => {
    const pkg = miniPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const result = cached(pkg, "nope", cache, junit);
    expect(result.code).toBe(126);
    expect(result.output).toContain("unknown suite nope; known: fast, other");
  });

  it("fails with the install message when no turbo binary is present", () => {
    const pkg = miniPackage({ turbo: false });
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(126);
    expect(result.output).toContain("turbo is not installed; run bun install");
  });
});

describe("run-tests-cached launcher initialization", () => {
  it("reports a statically imported module throwing at load as infra with no junit", () => {
    const pkg = miniPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    fs.mkdirSync(path.join(pkg, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(pkg, "scripts", "turbo-cache.ts"),
      'throw new Error("turbo-cache.ts failed to load");\n',
    );
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(126);
    expect(result.output).toContain("(infra)");
    expect(result.output).toContain("turbo-cache");
    expect(fs.existsSync(junit)).toBe(false);
  });

  it("reports a dynamically imported module throwing at load as infra with no junit", () => {
    const pkg = miniPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    fs.mkdirSync(path.join(pkg, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(pkg, "scripts", "test-suites.ts"),
      'throw new Error("test-suites.ts failed to load");\n',
    );
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(126);
    expect(result.output).toContain("(infra)");
    expect(result.output).toContain("test-suites");
    expect(fs.existsSync(junit)).toBe(false);
  });

  it("reports blocked scratch setup as infra with no junit", () => {
    const pkg = miniPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    fs.mkdirSync(path.join(pkg, ".cache", "suite", "fast.turbo.json"), {
      recursive: true,
    });
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(126);
    expect(result.output).toContain("(infra)");
    expect(result.output).toContain("scratch");
    expect(fs.existsSync(junit)).toBe(false);
  });

  it("still exits 1 with a failure junit for a real test failure", () => {
    const pkg = miniPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    fs.writeFileSync(
      path.join(pkg, "test", "a.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'it("a", () => expect(1).toBe(2));',
        "",
      ].join("\n"),
    );
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(1);
    expect(fs.readFileSync(junit, "utf8")).toContain("<failure");
  }, 300_000);
});

describe("run-tests-cached forced miss", () => {
  it("a fresh cache dir forces execution, so a warm cache cannot hide a failure", () => {
    const cache = makeTmp("turbo-cache-");
    const freshCache = makeTmp("turbo-cache-fresh-");
    const pkg = miniPackage();
    fs.writeFileSync(path.join(pkg, "outside.txt"), "green\n");
    fs.writeFileSync(
      path.join(pkg, "test", "a.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'import { readFileSync } from "node:fs";',
        'import path from "node:path";',
        'it("a", () =>',
        "  expect(",
        '    readFileSync(path.join(import.meta.dir, "../outside.txt"), "utf8").trim(),',
        '  ).toBe("green"));',
        "",
      ].join("\n"),
    );
    const junit = path.join(makeTmp("junit-"), "junit.xml");

    const miss = cached(pkg, "fast", cache, junit);
    expect(miss.code).toBe(0);
    expect(miss.output).toMatch(MISS);
    expect(
      fs.readdirSync(cache).filter((name) => name.endsWith(".tar.zst")),
    ).toHaveLength(1);

    // `outside.txt` is not a hashed suite input, so the warm cache entry still matches this tree; only the fresh cache dir forces execution.
    fs.writeFileSync(path.join(pkg, "outside.txt"), "red\n");

    // A fresh cache dir has nothing to replay, so it executes and fails.
    const fresh = cached(pkg, "fast", freshCache, junit);
    expect(fresh.code).toBe(1);
    expect(fresh.output).toMatch(MISS);
    expect(fs.readFileSync(junit, "utf8")).toContain("<failure");
  }, 300_000);
});

describe("suiteTimeoutSecFromGateDeadline", () => {
  const now = 1_700_000_000_000;
  const at = (offsetMs: number) => String(now + offsetMs);
  const translate = suiteTimeoutSecFromGateDeadline;

  it("translates remaining gate-deadline time instead of the 600s default", () => {
    expect(translate(at(1_800_000), undefined, now)).toBe(1800);
  });

  it("honors a tighter suite timeout over the gate deadline", () => {
    expect(translate(at(1_800_000), "300", now)).toBe(300);
    expect(translate(at(1_800_000), "3600", now)).toBe(1800);
    for (const raw of ["", "abc", "0", "-1"]) {
      expect(translate(at(1_800_000), raw, now)).toBe(1800);
    }
  });

  it("leaves the runner default in place without a usable gate deadline", () => {
    for (const raw of [undefined, "", "abc", "0", "-5"]) {
      expect(translate(raw, "300", now)).toBeUndefined();
      expect(translate(raw, undefined, now)).toBeUndefined();
    }
    expect(translate(at(-5000), undefined, now)).toBe(-5);
  });
});

describe("run-tests-cached gate deadline", () => {
  function runWithDeadline(
    pkg: string,
    cache: string,
    junit: string,
    env: Record<string, string>,
  ) {
    const result = spawnSync(process.execPath, wrapperArgs("fast"), {
      cwd: pkg,
      encoding: "utf8",
      env: { ...wrapperEnv(cache, junit), ...env },
    });
    return {
      code: result.status ?? -1,
      output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    };
  }

  function deadlineEnv(offsetMs: number): Record<string, string> {
    return { [GATE_DEADLINE_ENV]: String(Date.now() + offsetMs) };
  }

  function observerPackage(): string {
    const pkg = miniPackage();
    const body = [
      'import { expect, it } from "bun:test";',
      'import { writeFileSync } from "node:fs";',
      'import path from "node:path";',
      'it("records the suite timeout and admits slow work", async () => {',
      '  writeFileSync(path.join(import.meta.dir, "../observed.txt"), process.env.FACTORY_SUITE_TIMEOUT_SEC ?? "unset");',
      "  await new Promise((resolve) => setTimeout(resolve, 1500));",
      "  expect(1).toBe(1);",
      "});",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(pkg, "test", "a.test.ts"), body);
    return pkg;
  }

  function observedTimeout(pkg: string): number {
    const file = path.join(pkg, "observed.txt");
    return Number(fs.readFileSync(file, "utf8").trim());
  }

  it("admits work beyond 600s inside a larger gate deadline on a forced miss", () => {
    const pkg = observerPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const run = runWithDeadline(pkg, cache, junit, deadlineEnv(700_000));
    expect(run.code).toBe(0);
    expect(run.output).toMatch(MISS);
    expect(observedTimeout(pkg)).toBeGreaterThan(600);
    expect(observedTimeout(pkg)).toBeLessThanOrEqual(700);
    const hit = runWithDeadline(pkg, cache, junit, deadlineEnv(800_000));
    expect(hit.code).toBe(0);
    expect(hit.output).toMatch(HIT);
  }, 300_000);

  it("honors a tighter suite timeout over the gate deadline through turbo", () => {
    const pkg = observerPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const run = runWithDeadline(pkg, cache, junit, {
      [GATE_DEADLINE_ENV]: String(Date.now() + 700_000),
      FACTORY_SUITE_TIMEOUT_SEC: "500",
    });
    expect(run.code).toBe(0);
    expect(observedTimeout(pkg)).toBeGreaterThan(400);
    expect(observedTimeout(pkg)).toBeLessThanOrEqual(500);
  }, 300_000);

  it("expires at once on an already-passed gate deadline instead of the 600s default", () => {
    const pkg = observerPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const startedAt = Date.now();
    const run = runWithDeadline(pkg, cache, junit, deadlineEnv(-60_000));
    const elapsedMs = Date.now() - startedAt;
    expect(run.code).not.toBe(0);
    expect(run.output).toContain("suite deadline 0.001s exceeded");
    expect(elapsedMs).toBeLessThan(120_000);
  }, 300_000);
});

describe("purgeStaleEntries", () => {
  function entry(dir: string, name: string, ageMs: number, now: number): void {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "x");
    fs.utimesSync(file, (now - ageMs) / 1000, (now - ageMs) / 1000);
  }

  it("removes week-old entries once a day and keeps fresh ones", () => {
    const dir = makeTmpPath("turbo-purge-");
    fs.mkdirSync(dir);
    const now = Date.now();
    entry(dir, "old.tar.zst", 8 * DAY_MS, now);
    entry(dir, "new.tar.zst", DAY_MS, now);
    purgeStaleEntries(dir, now);
    expect(fs.readdirSync(dir).sort()).toEqual([".purged", "new.tar.zst"]);

    entry(dir, "late.tar.zst", 9 * DAY_MS, now);
    purgeStaleEntries(dir, now + DAY_MS / 2);
    expect(fs.existsSync(path.join(dir, "late.tar.zst"))).toBe(true);
    purgeStaleEntries(dir, now + 2 * DAY_MS);
    expect(fs.existsSync(path.join(dir, "late.tar.zst"))).toBe(false);
  });
});
