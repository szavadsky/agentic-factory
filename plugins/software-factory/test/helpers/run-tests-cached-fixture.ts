import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadSuites, type TestSuite } from "../../scripts/test-suites.js";
import { linkDir } from "./dir-link.js";
import { makeTmp } from "./tmp.js";

const REAL = path.resolve(import.meta.dir, "..", "..");

/**
 * A tiny package that carries the real runner and wrapper: suite `fast` owns
 * test/a.test.ts, which imports src/dep.ts, which imports src/deep.ts;
 * suite `other` owns test/b.test.ts.
 * src/unrelated.ts is imported by neither suite; prompts/shared.md is a runtime-read shared input of every suite.
 * Every `cached` call spawns a nested turbo and bun test, so these cases are spread
 * over several run-tests-cached*.test.ts files: `bun test --parallel` schedules whole files.
 */
export function miniPackage(options: { turbo?: boolean } = {}): string {
  const pkg = makeTmp("run-tests-cached-");
  for (const dir of ["scripts", "src", "schemas"]) {
    fs.cpSync(path.join(REAL, dir), path.join(pkg, dir), { recursive: true });
  }
  for (const file of ["package.json", "bun.lock"]) {
    fs.copyFileSync(path.join(REAL, file), path.join(pkg, file));
  }
  if (options.turbo === false) {
    fs.mkdirSync(path.join(pkg, "node_modules"), { recursive: true });
    for (const entry of fs.readdirSync(path.join(REAL, "node_modules"))) {
      if (entry === ".bin") continue;
      const source = path.join(REAL, "node_modules", entry);
      if (!fs.statSync(source).isDirectory()) continue;
      linkDir(source, path.join(pkg, "node_modules", entry));
    }
    fs.mkdirSync(path.join(pkg, "node_modules", ".bin"), { recursive: true });
  } else {
    linkDir(path.join(REAL, "node_modules"), path.join(pkg, "node_modules"));
  }
  const files: Record<string, string> = {
    "config/test-suites.json": JSON.stringify({
      suites: [
        {
          name: "fast",
          description: "fast behaviour",
          hangBoundSec: 60,
          files: ["test/a.test.ts"],
        },
        {
          name: "other",
          description: "other behaviour",
          hangBoundSec: 60,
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

/** The mini package's manifest, without copying the package: only the suites. */
export function manifestSuites(): TestSuite[] {
  const pkg = makeTmp("run-tests-cached-suites-");
  fs.mkdirSync(path.join(pkg, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(pkg, "config", "test-suites.json"),
    JSON.stringify({
      suites: [
        {
          name: "fast",
          description: "fast behaviour",
          hangBoundSec: 60,
          files: ["test/a.test.ts"],
        },
        {
          name: "other",
          description: "other behaviour",
          hangBoundSec: 60,
          files: ["test/b.test.ts"],
        },
      ],
    }),
  );
  return loadSuites(pkg);
}

export function wrapperArgs(suite: string): string[] {
  return ["scripts/run-tests-cached.ts", "--suite", suite];
}

export function wrapperEnv(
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
  delete env.FACTORY_TREE_ROOT;
  delete env.FACTORY_FLAKE_PATH;
  delete env.FACTORY_RUN_CONDITIONS_PATH;
  delete env.FACTORY_GATE_DEADLINE_AT_MS;
  delete env.FACTORY_SUITE_TIMEOUT_SEC;
  return {
    ...env,
    TURBO_CACHE_DIR: cache,
    FACTORY_JUNIT_PATH: junit,
    ...(conditions ? { FACTORY_RUN_CONDITIONS_PATH: conditions } : {}),
  };
}

interface CachedRun {
  code: number;
  output: string;
}

export function cached(
  pkg: string,
  suite: string,
  cache: string,
  junit: string,
  conditions?: string,
  slotDir?: string,
): CachedRun {
  const result = spawnSync(process.execPath, wrapperArgs(suite), {
    windowsHide: true,
    cwd: pkg,
    encoding: "utf8",
    env: wrapperEnv(cache, junit, conditions, slotDir),
  });
  return {
    code: result.status ?? -1,
    output: `${result.stdout}${result.stderr}`,
  };
}

export const HIT = /cache hit/;
export const MISS = /cache miss/;
