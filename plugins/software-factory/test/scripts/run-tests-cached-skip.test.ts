import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseJunit } from "../../src/core/checks/junit.js";
import { linkDir } from "../helpers/dir-link.js";
import { copyRunner } from "../helpers/run-tests-cached-fixture.js";
import { makeTmp } from "../helpers/tmp.js";

const WRAPPER = path.join("scripts", "run-tests-cached.ts");
const PACKAGE = path.resolve(import.meta.dir, "../..");

/** A package copy whose only suite is two passing test files, so the real cached wrapper runs in seconds. */
function fixturePackage(): string {
  const dir = makeTmp("cached-skip-");
  copyRunner(dir);
  for (const entry of ["config", "tsconfig.json"]) {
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
  it("leaves the skipped file's cases out, passes the file-count check, and re-keys the cache when the skip set changes", () => {
    const dir = fixturePackage();
    try {
      const skipFile = path.join(dir, "skip.json");
      const junit = path.join(dir, "out.xml");
      const conditions = path.join(dir, "out.conditions.json");
      const run = (skipped: string[]) => {
        fs.writeFileSync(
          skipFile,
          JSON.stringify([
            { tests: skipped, cause: "x", concernSeq: 1, repairSlug: "r" },
          ]),
        );
        const result = spawnSync(
          process.execPath,
          [WRAPPER, "--suite", "fast"],
          {
            cwd: dir,
            encoding: "utf8",
            env: {
              ...process.env,
              TURBO_CACHE_DIR: path.join(dir, "turbo-cache"),
              FACTORY_JUNIT_PATH: junit,
              FACTORY_RUN_CONDITIONS_PATH: conditions,
              FACTORY_SKIP_TESTS_PATH: skipFile,
              FACTORY_RUN_WAITS_PATH: undefined,
              FACTORY_RUN_BUDGET: undefined,
              FACTORY_TREE_ROOT: undefined,
            },
          },
        );
        const files = new Set(
          fs.existsSync(junit)
            ? parseJunit(fs.readFileSync(junit, "utf8")).cases.map((c) =>
                c.file?.replaceAll("\\", "/"),
              )
            : [],
        );
        const cache = fs.existsSync(conditions)
          ? JSON.parse(fs.readFileSync(conditions, "utf8")).cache
          : undefined;
        return {
          status: result.status,
          output: result.stdout + result.stderr,
          files,
          cache,
        };
      };

      /** The uncached runner in the same fixture package. */
      const runDirect = (junitPath: string) => {
        const env = { ...process.env };
        delete env.FACTORY_TEST_SLOT_HELD;
        delete env.FACTORY_TEST_SLOT_RUNNER;
        delete env.FACTORY_RUN_CONDITIONS_PATH;
        delete env.FACTORY_FLAKE_PATH;
        delete env.FACTORY_RUN_WAITS_PATH;
        delete env.FACTORY_RUN_BUDGET;
        delete env.FACTORY_TREE_ROOT;
        env.FACTORY_TEST_SLOT_DIR = path.join(dir, "direct-slots");
        env.FACTORY_JUNIT_PATH = junitPath;
        env.FACTORY_SKIP_TESTS_PATH = skipFile;
        const result = spawnSync(
          process.execPath,
          ["scripts/run-tests.ts", "--suite", "fast"],
          { cwd: dir, encoding: "utf8", env },
        );
        return {
          code: result.status ?? -1,
          output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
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

      fs.writeFileSync(junit, "stale");
      const all = run(["test/a.test.ts", "test/b.test.ts"]);
      expect(all.output).toContain("suite fast");
      expect(all.output).toContain("disabled by the CI/CD skip list");
      expect(all.status).toBe(1);
      expect(all.files.size).toBe(0);
      expect(fs.existsSync(junit)).toBe(false);

      // Wholly quarantined on this platform is red the same way, in both runners.
      const quarantinePath = path.join(dir, "config", "test-quarantine.json");
      const quarantinedEntries = ["test/a.test.ts", "test/b.test.ts"].map(
        (file) => ({
          file,
          reason: "fixture quarantine",
          owner: "suite-execution-floor",
        }),
      );
      fs.writeFileSync(
        quarantinePath,
        JSON.stringify({
          windows: quarantinedEntries,
          linux: quarantinedEntries,
          darwin: quarantinedEntries,
        }),
      );
      fs.writeFileSync(junit, "stale");
      const quarantined = run([]);
      expect(quarantined.status).toBe(1);
      expect(quarantined.output).toContain("suite fast");
      expect(quarantined.output).toContain("quarantined");
      expect(fs.existsSync(junit)).toBe(false);
      const directJunit = path.join(dir, "direct.xml");
      fs.writeFileSync(directJunit, "stale");
      const directQuarantined = runDirect(directJunit);
      expect(directQuarantined.code).toBe(1);
      expect(directQuarantined.output).toContain("suite fast");
      expect(directQuarantined.output).toContain("quarantined");
      expect(fs.existsSync(directJunit)).toBe(false);
      fs.writeFileSync(
        quarantinePath,
        JSON.stringify({ windows: [], linux: [], darwin: [] }),
      );

      // A report whose cases are all skipped is red and never a green replay.
      for (const name of ["a", "b"]) {
        fs.writeFileSync(
          path.join(dir, "test", `${name}.test.ts`),
          `import { it } from "bun:test";\nit.skip("${name} case", () => {});\n`,
        );
      }
      const skippedOnly = run([]);
      expect(skippedOnly.status).toBe(1);
      expect(skippedOnly.output).toContain("no executed cases");
      expect(skippedOnly.output).toContain("suite fast");
      expect(fs.existsSync(junit)).toBe(false);
      const skippedReplay = run([]);
      expect(skippedReplay.status).toBe(1);
      expect(skippedReplay.cache).toBe("miss");
      expect(skippedReplay.output).toContain("no executed cases");
      const directSkipped = runDirect(directJunit);
      expect(directSkipped.code).toBe(1);
      expect(directSkipped.output).toContain(
        "no executed cases for suite fast",
      );

      // A partly-skipped report passes and lists the skipped-only file fresh,
      // on cache replay, and directly.
      fs.writeFileSync(
        path.join(dir, "test", "a.test.ts"),
        `import { it } from "bun:test";\nit("a case", () => {});\n`,
      );
      fs.writeFileSync(
        path.join(dir, "test", "b.test.ts"),
        `import { it } from "bun:test";\nit.skip("b case", () => {});\n`,
      );
      const skippedNotice =
        "tests gate: skipped-only file(s) for suite fast: test/b.test.ts";
      fs.writeFileSync(junit, "stale");
      const partlySkipped = run([]);
      expect(partlySkipped.status).toBe(0);
      expect(partlySkipped.cache).toBe("miss");
      expect(partlySkipped.output.split(skippedNotice).length - 1).toBe(1);
      expect(fs.existsSync(junit)).toBe(true);
      const partlySkippedReplay = run([]);
      expect(partlySkippedReplay.status).toBe(0);
      expect(partlySkippedReplay.cache).toBe("hit");
      expect(partlySkippedReplay.output.split(skippedNotice).length - 1).toBe(
        1,
      );
      const directPartlySkipped = runDirect(directJunit);
      expect(directPartlySkipped.code).toBe(0);
      expect(directPartlySkipped.output).toContain(skippedNotice);

      // A selected file that reports no case at all stays red in both runners.
      fs.writeFileSync(path.join(dir, "test", "b.test.ts"), "");
      fs.writeFileSync(junit, "stale");
      const caseless = run([]);
      expect(caseless.status).toBe(1);
      expect(caseless.output).toContain("short file set");
      expect(caseless.output).toContain("test/b.test.ts");
      expect(fs.existsSync(junit)).toBe(false);
      const directCaseless = runDirect(directJunit);
      expect(directCaseless.code).toBe(1);
      expect(directCaseless.output).toContain("short file set");
      expect(directCaseless.output).toContain("test/b.test.ts");

      // An empty named suite is red by name in both runners, no stale XML.
      fs.writeFileSync(
        path.join(dir, "config", "test-suites.json"),
        JSON.stringify({
          suites: [
            { name: "fast", description: "empty fixture suite", files: [] },
            {
              name: "other",
              description: "owns the fixture files",
              files: ["test/a.test.ts", "test/b.test.ts"],
            },
          ],
        }),
      );
      fs.writeFileSync(junit, "stale");
      const empty = run([]);
      expect(empty.status).toBe(1);
      expect(empty.output).toContain("suite fast");
      expect(empty.output).toContain("empty suite");
      expect(fs.existsSync(junit)).toBe(false);
      fs.writeFileSync(directJunit, "stale");
      const directEmpty = runDirect(directJunit);
      expect(directEmpty.code).toBe(1);
      expect(directEmpty.output).toContain("empty suite");
      expect(fs.existsSync(directJunit)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
