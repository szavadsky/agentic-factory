import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { makeTmp, tmpBase } from "./tmp.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const TMP_MODULE = path.join(import.meta.dir, "tmp.ts");

describe("makeTmp", () => {
  test("creates an existing directory named by the prefix under the tmp base", () => {
    const dir = makeTmp("tmp-helper-probe-");

    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(path.dirname(dir)).toBe(tmpBase());
    expect(path.basename(dir).startsWith("tmp-helper-probe-")).toBe(true);
  });

  test("falls back to /tmp when TMPDIR sits under a .factory directory", () => {
    const owner = makeTmp("tmp-helper-owner-");
    const factoryTmp = path.join(owner, ".factory-runtime");
    fs.mkdirSync(factoryTmp);
    const priorTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = factoryTmp;
    try {
      const dir = makeTmp("tmp-helper-guard-");

      expect(tmpBase()).toBe("/tmp");
      expect(path.dirname(dir)).toBe("/tmp");
    } finally {
      if (priorTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = priorTmpdir;
    }
  });

  test("falls back to /tmp when TMPDIR sits inside a git repository", () => {
    const repo = makeTmp("tmp-helper-repo-");
    fs.mkdirSync(path.join(repo, ".git"));
    const gateTmp = path.join(repo, ".cache/gate");
    fs.mkdirSync(gateTmp, { recursive: true });
    const priorTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = gateTmp;
    try {
      const dir = makeTmp("tmp-helper-repo-guard-");

      expect(tmpBase()).toBe("/tmp");
      expect(path.dirname(dir)).toBe("/tmp");
    } finally {
      if (priorTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = priorTmpdir;
    }
  });

  test("removes its directory when the test file ends", () => {
    const work = makeTmp("tmp-helper-cleanup-");
    const reported = path.join(work, "dir.txt");
    const probe = path.join(work, "probe.test.ts");
    fs.writeFileSync(
      probe,
      [
        'import fs from "node:fs";',
        'import { test } from "bun:test";',
        `import { makeTmp } from ${JSON.stringify(TMP_MODULE)};`,
        'test("allocates a dir", () => {',
        `  fs.writeFileSync(${JSON.stringify(reported)}, makeTmp("tmp-helper-leak-"));`,
        "});",
      ].join("\n"),
    );

    const childEnv = { ...process.env };
    delete childEnv.FACTORY_JUNIT_PATH;
    delete childEnv.FACTORY_GATE_CPUS;

    const run = spawnSync(process.execPath, ["test", probe], {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      env: childEnv,
      timeout: 60_000,
    });

    expect(run.status).toBe(0);
    const dir = fs.readFileSync(reported, "utf8");
    expect(path.basename(dir).startsWith("tmp-helper-leak-")).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
  }, 60_000);
});
