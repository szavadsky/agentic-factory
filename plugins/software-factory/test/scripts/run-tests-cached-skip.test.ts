import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseJunit } from "../../src/core/checks/junit.js";
import { linkDir } from "../helpers/dir-link.js";
import { makeTmp } from "../helpers/tmp.js";

const WRAPPER = path.join("scripts", "run-tests-cached.ts");
const PACKAGE = path.resolve(import.meta.dir, "../..");

/** A package copy whose only suite is two passing test files, so the real cached wrapper runs in seconds. */
function fixturePackage(): string {
  const dir = makeTmp("cached-skip-");
  for (const entry of [
    "scripts",
    "src",
    "config",
    "package.json",
    "bun.lock",
    "tsconfig.json",
  ]) {
    fs.cpSync(path.join(PACKAGE, entry), path.join(dir, entry), {
      recursive: true,
    });
  }
  fs.writeFileSync(path.join(dir, "bunfig.toml"), "[test]\n");
  linkDir(path.join(PACKAGE, "node_modules"), path.join(dir, "node_modules"));
  fs.mkdirSync(path.join(dir, "test"));
  for (const name of ["a", "b"]) {
    fs.writeFileSync(
      path.join(dir, "test", `${name}.test.ts`),
      `import { it } from "bun:test";\nit("${name} case", () => {});\n`,
    );
  }
  fs.writeFileSync(
    path.join(dir, "config", "test-suites.json"),
    JSON.stringify({
      suites: [
        {
          name: "fast",
          description: "two fixture files",
          files: ["test/a.test.ts", "test/b.test.ts"],
        },
      ],
    }),
  );
  spawnSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

describe("run-tests-cached with a CI/CD skip list", () => {
  it.skipIf(process.platform === "win32")(
    "leaves the skipped file's cases out, passes the file-count check, and re-keys the cache when the skip set changes",
    () => {
      const dir = fixturePackage();
      try {
        const skipFile = path.join(dir, "skip.json");
        const run = (skipped: string[]) => {
          fs.writeFileSync(
            skipFile,
            JSON.stringify([
              { tests: skipped, cause: "x", concernSeq: 1, repairSlug: "r" },
            ]),
          );
          const junit = path.join(dir, "out.xml");
          const conditions = path.join(dir, "out.conditions.json");
          fs.rmSync(junit, { force: true });
          const result = spawnSync("bun", [WRAPPER, "--suite", "fast"], {
            cwd: dir,
            encoding: "utf8",
            env: {
              ...process.env,
              TURBO_CACHE_DIR: path.join(dir, "turbo-cache"),
              FACTORY_JUNIT_PATH: junit,
              FACTORY_RUN_CONDITIONS_PATH: conditions,
              FACTORY_SKIP_TESTS_PATH: skipFile,
            },
          });
          const files = new Set(
            fs.existsSync(junit)
              ? parseJunit(fs.readFileSync(junit, "utf8")).cases.map(
                  (c) => c.file,
                )
              : [],
          );
          const cache = JSON.parse(fs.readFileSync(conditions, "utf8")).cache;
          return {
            status: result.status,
            output: result.stdout + result.stderr,
            files,
            cache,
          };
        };

        const first = run(["test/b.test.ts"]);
        expect(first.output).not.toContain("short file set");
        expect(first.status).toBe(0);
        expect(first.cache).toBe("miss");
        expect([...first.files]).toEqual(["test/a.test.ts"]);

        const replay = run(["test/b.test.ts"]);
        expect(replay.status).toBe(0);
        expect(replay.cache).toBe("hit");
        expect([...replay.files]).toEqual(["test/a.test.ts"]);

        const changed = run(["test/a.test.ts"]);
        expect(changed.status).toBe(0);
        expect(changed.cache).toBe("miss");
        expect([...changed.files]).toEqual(["test/b.test.ts"]);

        const all = run(["test/a.test.ts", "test/b.test.ts"]);
        expect(all.output).toContain("disabled by the CI/CD skip list");
        expect(all.status).toBe(0);
        expect(all.files.size).toBe(0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
