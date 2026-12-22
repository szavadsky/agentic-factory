import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  MISS,
  cached,
  miniPackage,
} from "../helpers/run-tests-cached-fixture.js";
import { makeTmp } from "../helpers/tmp.js";

describe("run-tests-cached", () => {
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
