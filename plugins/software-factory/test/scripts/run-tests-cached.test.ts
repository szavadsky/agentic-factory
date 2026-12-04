import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { purgeStaleEntries } from "../../scripts/turbo-cache.js";
import { makeTmp } from "../helpers/tmp.js";

const REAL = path.resolve(import.meta.dir, "../..");
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A tiny package that carries the real runner and wrapper: suite `fast` owns
 * test/a.test.ts, which imports src/dep.ts, which imports src/deep.ts;
 * suite `other` owns test/b.test.ts.
 * src/unrelated.ts is imported by neither suite and is in no closure; prompts/shared.md is a runtime-read shared input of every suite.
 */
function miniPackage(): string {
  const pkg = makeTmp("run-tests-cached-");
  for (const dir of ["scripts", "src"]) {
    fs.cpSync(path.join(REAL, dir), path.join(pkg, dir), { recursive: true });
  }
  for (const file of ["package.json", "bun.lock"]) {
    fs.copyFileSync(path.join(REAL, file), path.join(pkg, file));
  }
  fs.symlinkSync(
    path.join(REAL, "node_modules"),
    path.join(pkg, "node_modules"),
  );
  const files: Record<string, string> = {
    "config/test-suites.json": JSON.stringify({
      suites: [
        {
          name: "fast",
          description: "fast behaviour",
          files: ["test/a.test.ts"],
        },
        {
          name: "other",
          description: "other behaviour",
          files: ["test/b.test.ts"],
        },
      ],
    }),
    "src/dep.ts": `import { deep } from "./deep.js";\nexport const value = deep;\n`,
    "src/deep.ts": "export const deep = 1;\n",
    "src/unrelated.ts": "export const unrelated = 1;\n",
    "test/a.test.ts": `import { expect, it } from "bun:test";\nimport { value } from "../src/dep.js";\nit("a", () => expect(value).toBe(1));\n`,
    "test/b.test.ts": `import { expect, it } from "bun:test";\nit("b", () => expect(1).toBe(1));\n`,
    "prompts/shared.md": "# shared\n",
  };
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(pkg, file)), { recursive: true });
    fs.writeFileSync(path.join(pkg, file), content);
  }
  return pkg;
}

function wrapperArgs(suite: string): string[] {
  return ["scripts/run-tests-cached.ts", "--suite", suite];
}

function wrapperEnv(
  cache: string,
  junit: string,
  conditions?: string,
  slotDir?: string,
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (slotDir) {
    delete env.FACTORY_TEST_SLOT_HELD;
    env.FACTORY_TEST_SLOT_DIR = slotDir;
  }
  delete env.FACTORY_GATE_CPUS;
  delete env.FACTORY_FLAKE_PATH;
  delete env.FACTORY_RUN_CONDITIONS_PATH;
  return {
    ...env,
    TURBO_CACHE_DIR: cache,
    FACTORY_JUNIT_PATH: junit,
    ...(conditions ? { FACTORY_RUN_CONDITIONS_PATH: conditions } : {}),
  };
}

interface Run {
  code: number;
  output: string;
}

function cached(
  pkg: string,
  suite: string,
  cache: string,
  junit: string,
  conditions?: string,
  slotDir?: string,
): Run {
  const result = spawnSync(process.execPath, wrapperArgs(suite), {
    cwd: pkg,
    encoding: "utf8",
    env: wrapperEnv(cache, junit, conditions, slotDir),
  });
  return {
    code: result.status ?? -1,
    output: `${result.stdout}${result.stderr}`,
  };
}

const HIT = /cache hit/;
const MISS = /cache miss/;

describe("run-tests-cached", () => {
  it("replays an unchanged suite from the cache on another export and records hit and miss conditions", () => {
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
  });

  it("takes no host test slot for a cache hit but takes one for a miss", () => {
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
  });

  it("fails a suite whose JUnit report covers fewer files than its manifest", () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    // An empty test file still counts as a suite manifest entry, but bun
    // writes no testsuite for it, so the report names one of the two files.
    fs.writeFileSync(
      path.join(pkg, "test/empty.test.ts"),
      'import { describe } from "bun:test";\ndescribe("empty", () => {});\n',
    );
    const manifestPath = path.join(pkg, "config/test-suites.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.suites[0].files = ["test/a.test.ts", "test/empty.test.ts"];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const result = cached(
      pkg,
      "fast",
      cache,
      path.join(makeTmp("junit-"), "junit.xml"),
    );
    expect(result.code).toBe(1);
    expect(result.output).toContain(
      "tests gate: short file set: 1 of 2 files for suite fast",
    );
  });

  it("re-runs only the suite whose import closure changed", () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
    expect(cached(pkg, "other", cache, junit).output).toMatch(MISS);

    // A source neither suite imports is in no closure.
    fs.appendFileSync(path.join(pkg, "src/unrelated.ts"), "// a comment\n");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(HIT);
    expect(cached(pkg, "other", cache, junit).output).toMatch(HIT);

    // A source one suite imports, one hop past the suite file, re-runs only that suite.
    fs.appendFileSync(path.join(pkg, "src/deep.ts"), "// a comment\n");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
    expect(cached(pkg, "other", cache, junit).output).toMatch(HIT);

    // A source the suite file imports directly re-runs only that suite.
    fs.appendFileSync(path.join(pkg, "src/dep.ts"), "// a comment\n");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
    expect(cached(pkg, "other", cache, junit).output).toMatch(HIT);

    // The other suite's test file is not this suite's input.
    fs.appendFileSync(path.join(pkg, "test/b.test.ts"), "// a comment\n");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(HIT);
    expect(cached(pkg, "other", cache, junit).output).toMatch(MISS);

    // The suite's own test file is its closure's root.
    fs.appendFileSync(path.join(pkg, "test/a.test.ts"), "// a comment\n");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
  }, 120_000);

  it("keys the test command's closure and ignores an unimported script", () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
    expect(cached(pkg, "other", cache, junit).output).toMatch(MISS);

    // A script outside the test command's closure re-runs nothing.
    fs.appendFileSync(path.join(pkg, "scripts/promote.ts"), "// a comment\n");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(HIT);
    expect(cached(pkg, "other", cache, junit).output).toMatch(HIT);

    // The test command shapes every run and is every suite's closure root.
    fs.appendFileSync(path.join(pkg, "scripts/run-tests.ts"), "// a comment\n");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
    expect(cached(pkg, "other", cache, junit).output).toMatch(MISS);
  }, 120_000);

  it("misses the memo and the cache when the closure walker changes", () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const closure = path.join(pkg, ".cache/suite/fast.closure.json");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
    expect(cached(pkg, "fast", cache, junit).output).toMatch(HIT);
    const before = JSON.parse(fs.readFileSync(closure, "utf8"));
    // A comment-only walker edit changes no closure edge, yet must miss both the memo and the cache.
    fs.appendFileSync(
      path.join(pkg, "scripts/suite-closure.ts"),
      "// walker comment\n",
    );
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
    const after = JSON.parse(fs.readFileSync(closure, "utf8"));
    expect(after.walker).not.toBe(before.walker);
    expect(after.files).toEqual(before.files);
    expect(cached(pkg, "fast", cache, junit).output).toMatch(HIT);
  }, 120_000);

  it("tracks an imported test helper and ignores an unimported one", () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    fs.writeFileSync(
      path.join(pkg, "test/helper.ts"),
      "export const helper = 1;\n",
    );
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
    expect(cached(pkg, "fast", cache, junit).output).toMatch(HIT);

    // An unimported helper is in no closure.
    fs.appendFileSync(path.join(pkg, "test/helper.ts"), "// a comment\n");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(HIT);

    // An imported helper rejoins the suite's closure.
    fs.writeFileSync(
      path.join(pkg, "test/a.test.ts"),
      `import { expect, it } from "bun:test";\nimport { value } from "../src/dep.js";\nimport { helper } from "./helper.js";\nit("a", () => {\n  expect(value).toBe(1);\n  expect(helper).toBe(1);\n});\n`,
    );
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
    expect(cached(pkg, "fast", cache, junit).output).toMatch(HIT);
    fs.appendFileSync(path.join(pkg, "test/helper.ts"), "// another comment\n");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
  });

  it("misses every suite when a prompt changes", () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
    expect(cached(pkg, "other", cache, junit).output).toMatch(MISS);
    expect(cached(pkg, "fast", cache, junit).output).toMatch(HIT);
    expect(cached(pkg, "other", cache, junit).output).toMatch(HIT);

    // Prompts are runtime-read shared inputs of every suite.
    fs.appendFileSync(path.join(pkg, "prompts/shared.md"), "# more\n");
    expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
    expect(cached(pkg, "other", cache, junit).output).toMatch(MISS);
  });

  it("never caches a red run and still delivers its report", () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    fs.writeFileSync(path.join(pkg, "src/dep.ts"), "export const value = 2;\n");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    for (let attempt = 0; attempt < 2; attempt++) {
      const red = cached(pkg, "fast", cache, junit);
      expect(red.code).not.toBe(0);
      expect(red.output).toMatch(MISS);
      expect(fs.readFileSync(junit, "utf8")).toContain("<failure");
    }
  });

  it("lets two exports write one hash concurrently and leaves one readable entry", async () => {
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
  });

  it("exits 1 for an unknown suite before running turbo", () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    const result = cached(pkg, "nope", cache, path.join(cache, "j.xml"));
    expect(result.code).toBe(1);
    expect(result.output).toContain("unknown suite nope; known: fast, other");
  });
});

describe("purgeStaleEntries", () => {
  function entry(dir: string, name: string, ageMs: number, now: number): void {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "x");
    fs.utimesSync(file, (now - ageMs) / 1000, (now - ageMs) / 1000);
  }

  it("removes week-old entries once a day and keeps fresh ones", () => {
    const dir = makeTmp("turbo-purge-");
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
