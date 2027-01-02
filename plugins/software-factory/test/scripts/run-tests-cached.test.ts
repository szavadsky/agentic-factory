import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  cacheState,
  reportedWorkers,
  TREE_INPUTS,
  treeInputsKey,
} from "../../scripts/run-tests-cached-core.js";
import { purgeStaleEntries } from "../../scripts/turbo-cache.js";
import {
  removeFileSync,
  removeTreeSync,
  renameSyncWithRetry,
} from "../../src/core/fs-retry.js";
import {
  cached,
  HIT,
  MISS,
  miniPackage,
} from "../helpers/run-tests-cached-fixture.js";
import { makeTmp, makeTmpPath, writeTmpFile } from "../helpers/tmp.js";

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
      removeFileSync(junit);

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
    "takes no gate lease for a cache hit but takes one for a miss",
    () => {
      const cache = makeTmp("turbo-cache-");
      const first = miniPackage();
      const second = miniPackage();
      for (const pkg of [first, second]) {
        fs.mkdirSync(path.join(pkg, ".factory"), { recursive: true });
        fs.writeFileSync(
          path.join(pkg, ".factory", "repo.yaml"),
          [
            "baseBranch: main",
            "gates:",
            "  - id: tests",
            "    command: bun test",
            "    semaphores: [tests-gate]",
            "semaphores:",
            "  - name: tests-gate",
            "    max: 8",
            "",
          ].join("\n"),
        );
      }
      const junit = path.join(makeTmp("junit-"), "out", "junit.xml");
      const leaseDb = path.join(makeTmp("miss-lease-"), "leases.sqlite");

      const miss = cached(first, "fast", cache, junit, undefined, leaseDb);
      expect(miss.output).toMatch(MISS);
      expect(fs.existsSync(leaseDb)).toBe(true);

      const hitDb = path.join(makeTmp("hit-lease-"), "leases.sqlite");
      const hit = cached(second, "fast", cache, junit, undefined, hitDb);
      expect(hit.code).toBe(0);
      expect(hit.output).toMatch(HIT);
      expect(fs.existsSync(hitDb)).toBe(false);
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
    "misses after a file above the package changes, at the root or deep in a tree",
    () => {
      const cache = makeTmp("turbo-cache-");
      const tree = makeTmp("tree-");
      const pkg = path.join(tree, "plugins", "software-factory");
      fs.mkdirSync(path.dirname(pkg));
      renameSyncWithRetry(miniPackage(), pkg);
      writeTmpFile(
        pkg,
        "test/a.test.ts",
        [
          `import { it } from "bun:test";`,
          `import { treeFile } from "../scripts/tree-file.js";`,
          `treeFile(".gitignore");`,
          `treeFile("plugins/self-improve");`,
          `it("a", () => {});`,
          "",
        ].join("\n"),
      );
      const ignore = path.join(tree, ".gitignore");
      fs.writeFileSync(ignore, "node_modules/\n.review-tmp/\n");
      const junit = path.join(makeTmp("junit-"), "junit.xml");

      expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);
      expect(cached(pkg, "fast", cache, junit).output).toMatch(HIT);

      expect(cached(pkg, "other", cache, junit).output).toMatch(MISS);
      fs.writeFileSync(ignore, "node_modules/\n");
      const edited = cached(pkg, "fast", cache, junit);
      expect(edited.code).toBe(0);
      expect(edited.output).toMatch(MISS);

      writeTmpFile(tree, "plugins/self-improve/config/process.yaml", "a: 1\n");
      const added = cached(pkg, "fast", cache, junit);
      expect(added.code).toBe(0);
      expect(added.output).toMatch(MISS);

      const other = cached(pkg, "other", cache, junit);
      expect(other.code).toBe(0);
      expect(other.output).toMatch(HIT);
    },
  );

  it.skipIf(process.platform === "win32")(
    "stays cached on an edit outside the suite's dependency tree and misses on one inside it",
    () => {
      const cache = makeTmp("turbo-cache-");
      const pkg = miniPackage();
      const junit = path.join(makeTmp("junit-"), "junit.xml");
      const conditions = path.join(makeTmp("conditions-"), "run.json");
      expect(cached(pkg, "fast", cache, junit).output).toMatch(MISS);

      writeTmpFile(pkg, "src/unrelated.ts", "export const unrelated = 2;\n");
      writeTmpFile(pkg, "test/b.test.ts", "// another suite's file\n");
      writeTmpFile(pkg, "scripts/unused.ts", "export {};\n");
      const outside = cached(pkg, "fast", cache, junit, conditions);
      expect(outside.code).toBe(0);
      expect(outside.output).toMatch(HIT);
      expect(JSON.parse(fs.readFileSync(conditions, "utf8"))).toMatchObject({
        cache: "hit",
        suite: "fast",
      });

      writeTmpFile(pkg, "src/deep.ts", "export const deep = 2;\n");
      const inside = cached(pkg, "fast", cache, junit);
      expect(inside.output).toMatch(MISS);
      expect(inside.code).toBe(1);
    },
  );

  /** The tree key of the checkout at `root`, resolved there and nowhere else. */
  function keyOf(root: string): string {
    return treeInputsKey((rel) => {
      const file = path.join(root, rel);
      return fs.existsSync(file) ? file : undefined;
    }, TREE_INPUTS);
  }

  /** One file of each input above the package that a test reads. */
  const TREE_READS = [
    ".gitignore",
    ".github/workflows/ci.yml",
    "bootstrap/shakedown/run.sh",
    "plugins/self-improve/fixtures/saga/intent.md",
    "bun.lock",
    "dependency-licenses.json",
  ];

  function treeWithReads(): string {
    const tree = makeTmp("tree-");
    for (const rel of TREE_READS) writeTmpFile(tree, rel, "one\n");
    return tree;
  }

  it("moves the tree key on an edit to any file above the package a test reads", () => {
    const tree = treeWithReads();
    for (const rel of TREE_READS) {
      const before = keyOf(tree);
      writeTmpFile(tree, rel, "two\n");
      expect(keyOf(tree), rel).not.toBe(before);
    }
  });

  it("moves the tree key on a renamed or removed file, not on the checkout's location", () => {
    const tree = treeWithReads();
    const original = keyOf(tree);
    expect(keyOf(treeWithReads())).toBe(original);

    const script = path.join(tree, "bootstrap", "shakedown", "run.sh");
    renameSyncWithRetry(script, `${script}.bak`);
    const renamed = keyOf(tree);
    expect(renamed).not.toBe(original);

    removeFileSync(`${script}.bak`);
    expect(keyOf(tree)).not.toBe(renamed);
    removeTreeSync(path.join(tree, "bootstrap"));
    expect(keyOf(tree)).not.toBe(original);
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
  });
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
