import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  makeShakedownRepo,
  runShakedown,
} from "../../src/cli/commands/shakedown.js";
import { linkDir } from "../helpers/dir-link.js";
import { treeFile } from "../../scripts/tree-file.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const MAKE_REPO_SH = treeFile("bootstrap/shakedown/make-repo.sh");
const RUN_SH = treeFile("bootstrap/shakedown/run.sh");
const INTENT_MD = treeFile("bootstrap/shakedown/intent.md");
const SHAKEDOWN_RUN_YAML = treeFile("bootstrap/run/shakedown.yaml");

function fakeBunDir(behavior: "ok" | "fail-test" = "ok"): {
  dir: string;
  argvLog: string;
} {
  const dir = makeTmp("factory-fakebun-");
  const argvLog = path.join(dir, "bun-argv.log");
  const testExit = behavior === "fail-test" ? 1 : 0;
  const script = `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(argvLog)}
if [ "$1" = "test" ]; then
  exit ${testExit}
fi
if [ -f "$1" ]; then
  exec ${JSON.stringify(process.execPath)} "$@"
fi
if [ "$1" = "run" ] && [ -f "$2" ]; then
  shift
  exec ${JSON.stringify(process.execPath)} "$@"
fi
exit 0
`;
  const bunBin = path.join(dir, "bun");
  fs.writeFileSync(bunBin, script, "utf8");
  fs.chmodSync(bunBin, 0o755);
  return { dir, argvLog };
}

function fakePinDir(
  pinRoot: string,
  opts: { initExit?: number; runExit?: number; statusExit?: number } = {},
): { pin: string; callsLog: string } {
  const build = path.join(pinRoot, "rev123456789");
  const binDir = path.join(build, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const callsLog = path.join(pinRoot, "factory-calls.log");
  fs.writeFileSync(
    path.join(binDir, "factory.ts"),
    [
      'import fs from "node:fs";',
      `const log = ${JSON.stringify(callsLog)};`,
      'fs.appendFileSync(log, process.argv.slice(2).join(" ") + "\\n");',
      "const cmd = process.argv[2];",
      `if (cmd === "init") process.exit(${opts.initExit ?? 0});`,
      `if (cmd === "run") process.exit(${opts.runExit ?? 0});`,
      `if (cmd === "status") process.exit(${opts.statusExit ?? 0});`,
      "",
    ].join("\n"),
    "utf8",
  );
  const current = path.join(pinRoot, "current");
  linkDir(build, current);
  return { pin: build, callsLog };
}

function seedRepo(): TmpRepo {
  const repo = createTmpRepo();
  repo.writeFile(".gitignore", "node_modules\n");
  for (const pkgRel of [
    "scripts/shakedown-make-repo.ts",
    "scripts/shakedown-run.ts",
    "src/cli/commands/shakedown.ts",
    "src/cli/commands/bootstrap-dispatch.ts",
    "src/cli/commands/promote.ts",
    "src/cli/commands/types.ts",
    "src/core/env.ts",
    "src/core/json.ts",
    "src/core/text.ts",
    "src/core/seam-marker.ts",
    "src/core/scratch-owner.ts",
    "src/core/scratch-owner-types.ts",
    "src/core/package-root.ts",
    "src/core/logger.ts",
    "src/core/logger-types.ts",
    "src/core/os/index.ts",
    "src/core/os/shared.ts",
    "src/core/os/spawned-process.ts",
    "src/core/os/types.ts",
    "src/core/os/linux.ts",
    "src/core/os/darwin.ts",
    "src/core/os/windows.ts",
    "src/core/os/windows-job.ts",
    "src/core/os/windows-job-types.ts",
    "src/core/os/windows-create-process.ts",
    "src/core/os/windows-kill.ts",
    "src/core/os/windows-kill-types.ts",
    "src/core/os/windows-lock.ts",
    "src/core/os/windows-cwd.ts",
    "src/core/os/windows-spawn.ts",
    "src/core/os/windows-scratch.ts",
    "src/core/os/shell-scratch.ts",
    "src/kernel/pins-root.ts",
  ]) {
    repo.writeFile(
      `plugins/software-factory/${pkgRel}`,
      fs.readFileSync(path.join(PACKAGE_ROOT, pkgRel), "utf8"),
    );
  }
  for (const [treeRel, file] of [
    ["bootstrap/shakedown/make-repo.sh", MAKE_REPO_SH],
    ["bootstrap/shakedown/run.sh", RUN_SH],
    ["bootstrap/shakedown/intent.md", INTENT_MD],
    ["bootstrap/run/shakedown.yaml", SHAKEDOWN_RUN_YAML],
  ] as const) {
    repo.writeFile(treeRel, fs.readFileSync(file as string, "utf8"));
  }
  repo.commit("seed shakedown");
  // Untracked: the shell faces run the TypeScript commands from this tree,
  // which imports the package logger.
  linkDir(
    path.join(PACKAGE_ROOT, "node_modules"),
    path.join(repo.dir, "plugins/software-factory/node_modules"),
  );
  return repo;
}

describe("makeShakedownRepo", () => {
  it.skipIf(process.platform === "win32")(
    "creates an initial green git repository at dest",
    () => {
      const tmp = makeTmp("shakedown-make-");
      const dest = path.join(tmp, "kv");
      const { dir: bunDir, argvLog } = fakeBunDir("ok");
      try {
        const created = makeShakedownRepo({
          dest,
          env: { ...process.env, PATH: `${bunDir}:${process.env.PATH}` },
        });
        expect(created).toBe(dest);
        expect(fs.existsSync(path.join(dest, "package.json"))).toBe(true);
        expect(fs.existsSync(path.join(dest, "tsconfig.json"))).toBe(true);
        expect(fs.existsSync(path.join(dest, ".gitignore"))).toBe(true);
        expect(fs.existsSync(path.join(dest, "README.md"))).toBe(true);
        expect(fs.existsSync(path.join(dest, "src/version.ts"))).toBe(true);
        expect(fs.existsSync(path.join(dest, "test/version.test.ts"))).toBe(
          true,
        );

        const gitLog = spawnSync("git", ["log", "-1", "--pretty=%s"], {
          cwd: dest,
          encoding: "utf8",
        });
        expect(gitLog.stdout.trim()).toBe("empty green project");

        const calls = fs.readFileSync(argvLog, "utf8").trim().split("\n");
        expect(calls).toEqual(["install --silent", "test", "run typecheck"]);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.rmSync(bunDir, { recursive: true, force: true });
      }
    },
  );

  it("refuses to overwrite an existing destination and fails on missing dest", () => {
    const tmp = makeTmp("shakedown-exists-");
    try {
      expect(() => makeShakedownRepo({ dest: "" })).toThrow(
        "usage: make-repo.sh <dest-dir>",
      );
      expect(() => makeShakedownRepo({ dest: tmp })).toThrow(
        `refusing to overwrite ${tmp}`,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "fails loudly when bun test fails before committing",
    () => {
      const tmp = makeTmp("shakedown-red-");
      const dest = path.join(tmp, "kv");
      const { dir: bunDir } = fakeBunDir("fail-test");
      try {
        expect(() =>
          makeShakedownRepo({
            dest,
            env: { ...process.env, PATH: `${bunDir}:${process.env.PATH}` },
          }),
        ).toThrow("bun failed with exit 1");
        const gitLog = spawnSync("git", ["rev-parse", "HEAD"], {
          cwd: dest,
          encoding: "utf8",
        });
        expect(gitLog.status).not.toBe(0);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.rmSync(bunDir, { recursive: true, force: true });
      }
    },
  );
});

describe("runShakedown", () => {
  it("fails loudly when no pinned current build exists", () => {
    const pinRoot = makeTmp("shakedown-nopin-");
    try {
      expect(() =>
        runShakedown({
          shakedownDir: path.join(pinRoot, "shakedown"),
          target: path.join(pinRoot, "target"),
          env: { ...process.env, FACTORY_PIN_ROOT: pinRoot },
        }),
      ).toThrow("no pinned build: run bootstrap/promote.sh first");
    } finally {
      fs.rmSync(pinRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "runs init, run, status against the pin, preserves run exit code and tolerates status failure",
    () => {
      const root = makeTmp("shakedown-run-");
      const pinRoot = path.join(root, "pins");
      const target = path.join(root, "kv-target");
      const customConfig = path.join(root, "custom.yaml");
      fs.writeFileSync(customConfig, "aliases: {}\n", "utf8");
      const { pin, callsLog } = fakePinDir(pinRoot, {
        runExit: 3,
        statusExit: 1,
      });
      const { dir: bunDir } = fakeBunDir("ok");
      const shakedownDir = path.join(root, "shakedown");
      fs.mkdirSync(shakedownDir, { recursive: true });
      fs.writeFileSync(path.join(shakedownDir, "intent.md"), "# kv\n", "utf8");
      const lines: string[] = [];
      const origLog = console.log;
      console.log = (msg: string) => lines.push(msg);
      try {
        const code = runShakedown({
          shakedownDir,
          target,
          env: {
            ...process.env,
            PATH: `${bunDir}:${process.env.PATH}`,
            FACTORY_PIN_ROOT: pinRoot,
            RUN_CONFIG: customConfig,
            ITERATIONS: "2",
          },
        });
        expect(code).toBe(3);
        expect(lines.at(-1)).toBe(
          `target=${target} pin=${fs.realpathSync(pin)} run_exit=3`,
        );
        const calls = fs.readFileSync(callsLog, "utf8").trim().split("\n");
        expect(calls).toEqual([
          `init --repo ${target} --goal kv --intent ${path.join(shakedownDir, "intent.md")}`,
          `run --repo ${target} --goal kv --run-config ${customConfig} --iterations 2`,
          `status --repo ${target} --goal kv`,
        ]);
      } finally {
        console.log = origLog;
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(bunDir, { recursive: true, force: true });
      }
    },
  );

  it("defaults target under HOME with timestamp when target is omitted and fails if init fails", () => {
    const root = makeTmp("shakedown-home-");
    const home = path.join(root, "home");
    const pinRoot = path.join(root, "pins");
    fs.mkdirSync(home, { recursive: true });
    fakePinDir(pinRoot, { initExit: 2 });
    const { dir: bunDir } = fakeBunDir("ok");
    const shakedownDir = path.join(root, "shakedown");
    fs.mkdirSync(shakedownDir, { recursive: true });
    fs.writeFileSync(path.join(shakedownDir, "intent.md"), "# kv\n", "utf8");
    try {
      expect(() =>
        runShakedown({
          shakedownDir,
          now: new Date("2026-11-26T04:05:06"),
          env: {
            ...process.env,
            HOME: home,
            PATH: `${bunDir}:${process.env.PATH}`,
            FACTORY_PIN_ROOT: pinRoot,
          },
        }),
      ).toThrow("bun failed with exit 2");
      expect(
        fs.existsSync(
          path.join(home, ".local/share/factory/shakedown/kv-20261126T040506"),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(bunDir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(
  MAKE_REPO_SH === undefined ||
    RUN_SH === undefined ||
    INTENT_MD === undefined ||
    SHAKEDOWN_RUN_YAML === undefined,
)("shakedown shell faces", () => {
  it.skipIf(process.platform === "win32")(
    "forwards arguments from make-repo.sh and run.sh to the TypeScript commands",
    () => {
      const repo = seedRepo();
      const tmp = makeTmp("shakedown-sh-");
      const pinRoot = path.join(tmp, "pins");
      const { pin } = fakePinDir(pinRoot, { runExit: 0 });
      const { dir: bunDir } = fakeBunDir("ok");
      const makeDest = path.join(tmp, "repo-direct");
      const runDest = path.join(tmp, "repo-via-run");
      const env = {
        ...process.env,
        PATH: `${bunDir}:${process.env.PATH}`,
        FACTORY_PIN_ROOT: pinRoot,
      };
      try {
        const missing = spawnSync(
          "bash",
          [path.join(repo.dir, "bootstrap/shakedown/make-repo.sh")],
          { cwd: repo.dir, env, encoding: "utf8" },
        );
        expect(missing.status).toBe(1);
        expect(missing.stderr).toContain("usage: make-repo.sh <dest-dir>");

        const made = spawnSync(
          "bash",
          [path.join(repo.dir, "bootstrap/shakedown/make-repo.sh"), makeDest],
          { cwd: repo.dir, env, encoding: "utf8" },
        );
        expect(made.status).toBe(0);
        expect(made.stdout.trim()).toBe(makeDest);

        const ran = spawnSync(
          "bash",
          [path.join(repo.dir, "bootstrap/shakedown/run.sh"), runDest],
          { cwd: repo.dir, env, encoding: "utf8" },
        );
        expect(ran.status).toBe(0);
        expect(ran.stdout).toContain(
          `target=${runDest} pin=${fs.realpathSync(pin)} run_exit=0`,
        );
      } finally {
        repo.cleanup();
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.rmSync(bunDir, { recursive: true, force: true });
      }
    },
  );
});
