import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { initGoal } from "../../src/cli/commands.js";
import { dispatch } from "../../src/cli/dispatch.js";
import { removeFileSync } from "../../src/core/fs-retry.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runGoal } from "../../src/kernel/launch.js";
import { ensureMultirepoFixture } from "../../src/kernel/rotation-fixture.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { validRunConfig } from "../helpers/validate.js";
import { DEFAULT_RUN_YAML } from "../kernel/e2e-helpers.js";
import { scriptKernelRoleFallbacks } from "../kernel/fake-defaults.js";
import { outcome } from "../kernel/test-env.js";

/** A stand-in for the live self checkout, with a `main` to clone. */
function selfSource(): TmpRepo {
  const source = createTmpRepo({
    dir: path.join(makeTmp("fixture-src-"), "self"),
  });
  source.writeFile("plugins/software-factory/package.json", "{}\n");
  source.commit("self content");
  return source;
}

function umbrellaDir(): string {
  return path.join(makeTmp("fixture-umbrella-"), "umbrella");
}

/** Every path under `root` with its size and mtime, so any write shows up. */
function snapshot(root: string, skip?: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      // git auto-maintenance creates this transient lock; it says nothing about the fixture.
      if (entry.name === "maintenance.lock") continue;
      if (skip && path.join(dir, entry.name) === skip) continue;
      const full = path.join(dir, entry.name);
      const stat = fs.statSync(full);
      // A directory's mtime moves as entries come and go, and those entries are listed anyway.
      out.push(
        entry.isDirectory()
          ? path.relative(root, full)
          : `${path.relative(root, full)} ${stat.size} ${stat.mtimeMs}`,
      );
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  return out.sort();
}

/** A fake `bun` on PATH: logs `$PWD` and its args, exits $FAKE_BUN_EXIT (default 0). No real install, typecheck or test run. */
function fakeBun(root: string): { dir: string; log: string; read(): string[] } {
  const dir = path.join(root, "bin");
  const log = path.join(root, "bun.log");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "bun"),
    [
      "#!/bin/sh",
      'printf \'%s %s\\n\' "$PWD" "$*" >> "$FAKE_BUN_LOG"',
      'exit "${FAKE_BUN_EXIT:-0}"',
      "",
    ].join("\n"),
  );
  fs.chmodSync(path.join(dir, "bun"), 0o755);
  return {
    dir,
    log,
    read: () =>
      fs.existsSync(log)
        ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
        : [],
  };
}

function runShipped(
  cmd: string,
  cwd: string,
  fake: ReturnType<typeof fakeBun>,
  extra: Record<string, string> = {},
) {
  return spawnSync("sh", ["-c", cmd], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fake.dir}${path.delimiter}${process.env.PATH}`,
      FAKE_BUN_LOG: fake.log,
      ...extra,
    },
  });
}

/**
 * The cwd as `sh` spells it: MSYS maps a Windows path to its own form, so the
 * fake bun's `$PWD` and a native expectation would never agree.
 */
function shellPwd(cwd: string): string {
  const res = spawnSync("sh", ["-c", "pwd"], { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`pwd failed in ${cwd}: ${res.stderr}`);
  return res.stdout.trim();
}

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = err;
  }
}

describe("rotate fixture multirepo", () => {
  it("builds the umbrella, then changes nothing on a second run", async () => {
    const source = selfSource();
    const dir = umbrellaDir();
    const first = await ensureMultirepoFixture({ dir, selfRepo: source.dir });
    expect(first.changes.length).toBeGreaterThan(0);
    for (const name of ["self", "dummy-a", "dummy-b"]) {
      expect(fs.existsSync(path.join(dir, name, ".git"))).toBe(true);
    }
    expect(
      fs.existsSync(
        path.join(dir, "self/plugins/software-factory/package.json"),
      ),
    ).toBe(true);
    const before = snapshot(dir);
    const second = await ensureMultirepoFixture({ dir, selfRepo: source.dir });
    expect(second.changes).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
  });

  it("fast-forwards only the clone's main when the source advances", async () => {
    const source = selfSource();
    const dir = umbrellaDir();
    await ensureMultirepoFixture({ dir, selfRepo: source.dir });
    const clone = path.join(dir, "self");
    const restBefore = snapshot(dir, clone);
    source.writeFile("later.txt", "later\n");
    const tip = source.commit("later");
    const report = await ensureMultirepoFixture({ dir, selfRepo: source.dir });
    expect(report.changes).toHaveLength(1);
    expect(
      source.git(["rev-parse", "HEAD"], { cwd: clone }).stdout.trim(),
    ).toBe(tip);
    expect(snapshot(dir, clone)).toEqual(restBefore);
    expect(
      source.git(["push", "origin", "main"], { cwd: clone, allowFail: true })
        .code,
    ).not.toBe(0);
  });

  it("leaves a clone whose main is ahead of the source alone", async () => {
    const source = selfSource();
    const dir = umbrellaDir();
    await ensureMultirepoFixture({ dir, selfRepo: source.dir });
    const clone = path.join(dir, "self");
    fs.writeFileSync(path.join(clone, "landed.txt"), "landed\n");
    source.git(["add", "landed.txt"], { cwd: clone });
    source.git(["commit", "-m", "landed"], { cwd: clone });
    const before = snapshot(dir);
    const report = await ensureMultirepoFixture({ dir, selfRepo: source.dir });
    expect(report.changes).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
  });

  it("refuses a clone checked out on a branch other than main", async () => {
    const source = selfSource();
    const dir = umbrellaDir();
    await ensureMultirepoFixture({ dir, selfRepo: source.dir });
    const clone = path.join(dir, "self");
    source.git(["checkout", "-b", "other"], { cwd: clone });
    source.writeFile("later.txt", "later\n");
    source.commit("later");
    const before = snapshot(dir);
    await expect(
      ensureMultirepoFixture({ dir, selfRepo: source.dir }),
    ).rejects.toThrow('is on "other", expected "main"');
    expect(snapshot(dir)).toEqual(before);
    expect(
      source
        .git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: clone })
        .stdout.trim(),
    ).toBe("other");
  });

  it("refuses a --dir inside a live worktree", async () => {
    const source = selfSource();
    const inside = path.join(source.dir, "nested/umbrella");
    await expect(
      ensureMultirepoFixture({ dir: inside, selfRepo: source.dir }),
    ).rejects.toThrow("inside the git worktree");
    expect(fs.existsSync(inside)).toBe(false);
    const linked = source.createWorktree("linked");
    await expect(
      ensureMultirepoFixture({
        dir: path.join(linked, "u"),
        selfRepo: source.dir,
      }),
    ).rejects.toThrow("inside the git worktree");
  });

  it("validates the umbrella repo.yaml and inits a scratch goal", async () => {
    const source = selfSource();
    const dir = umbrellaDir();
    const code = await quiet(() =>
      dispatch([
        "rotate",
        "fixture",
        "multirepo",
        "--dir",
        dir,
        "--repo",
        source.dir,
      ]),
    );
    expect(code).toBe(0);
    // The umbrella carries no run config: a launch names one with --run-config.
    const runConfig = path.join(path.dirname(dir), "run.yaml");
    fs.writeFileSync(runConfig, validRunConfig());
    expect(
      await quiet(() =>
        dispatch([
          "validate",
          path.join(dir, ".factory/repo.yaml"),
          "--run-config",
          runConfig,
        ]),
      ),
    ).toBe(0);
    const intent = path.join(path.dirname(dir), "INTENT.md");
    fs.writeFileSync(intent, "# Goal\n\nScratch.\n");
    const init = await initGoal({ repo: dir, goal: "scratch", intent });
    expect(fs.existsSync(init.goalDir)).toBe(true);
  });

  it("lands a scratch task in the self clone through the fake harness", async () => {
    const source = selfSource();
    const base = makeTmp("fixture-launch-");
    const dir = path.join(base, "umbrella");
    await ensureMultirepoFixture({ dir, selfRepo: source.dir });
    // The fixture's real gates need the clone's installed dependencies; a no-op gate keeps the launch hermetic.
    fs.writeFileSync(
      path.join(dir, ".factory/repo.yaml"),
      "baseBranch: main\ngitBackEnd: { name: repo-xml, layout: .factory/repos.xml }\nsetup: []\ngates: [{ id: ok, command: 'true' }]\n",
    );
    fs.writeFileSync(
      path.join(dir, ".factory/run.yaml"),
      `${DEFAULT_RUN_YAML.replace("iterations: 1", "iterations: 2")}worktreeRoot: ${JSON.stringify(path.join(base, "wt"))}\nsessions:\n  dir: ${JSON.stringify(path.join(base, "sessions"))}\n  keepRuns: 1\n  retention: short\n`,
    );
    const intent = path.join(base, "INTENT.md");
    fs.writeFileSync(intent, "# Goal\n\n[[Alpha]] Land one change.\n");
    const init = await initGoal({ repo: dir, goal: "demo", intent });
    fs.writeFileSync(path.join(init.goalDir, "class.yaml"), "class: bigger\n");

    const harness = new FakeHarness({ id: "fake" });
    scriptKernelRoleFallbacks(harness);
    let architectCalls = 0;
    harness.script(
      (req, ctx) => {
        const { step } = fakeTurnIdentity(req);
        if (step === "architect") {
          architectCalls += 1;
          const done = architectCalls > 1;
          if (!done) {
            fs.writeFileSync(
              path.join(init.goalDir, "plan.md"),
              "# Plan\n\n- alpha — Change self.\n",
            );
          }
          fs.writeFileSync(
            path.join(init.goalDir, "delivery-status.md"),
            done
              ? "- Alpha — satisfied: alpha\n"
              : "- Alpha — planned: `alpha`\n",
          );
          ctx.writeOutcome(
            outcome({
              summary: done ? "goal complete" : "planned",
              decision: done ? "done" : "continue",
            }),
          );
        } else if (step === "pm") {
          fs.mkdirSync(path.join(init.goalDir, "tasks"), { recursive: true });
          fs.writeFileSync(
            path.join(init.goalDir, "tasks/alpha.md"),
            "---\nslug: alpha\ntitle: Alpha\nkind: development\nflow: implement-review\ndeps: []\nscope: [alpha.txt]\nsource: plan / alpha\n---\n\nWrite alpha.txt in self.\n",
          );
          ctx.writeOutcome(outcome({ summary: "derived alpha" }));
        } else if (step === "implement") {
          const selfTree = path.join(path.dirname(req.cwd), "self");
          fs.writeFileSync(path.join(selfTree, "alpha.txt"), "alpha\n");
          source.git(["add", "alpha.txt"], { cwd: selfTree });
          source.git(["commit", "-m", "alpha work"], { cwd: selfTree });
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "implemented alpha",
              changeSummary: "implemented alpha",
            }),
          );
        } else {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "approved alpha",
            }),
          );
        }
        return fakeTurnResult(req);
      },
      {
        when: (req) => {
          const { step } = fakeTurnIdentity(req);
          return (
            step === "architect" ||
            step === "pm" ||
            step === "implement" ||
            step === "review"
          );
        },
        fallback: true,
      },
    );

    const liveBranches = source.git(["branch", "--list"]).stdout;
    const result = await quiet(() =>
      runGoal({
        repo: dir,
        goal: "demo",
        harnesses: { fake: harness },
        priceSource: testPriceSource(base),
        baseGates: false,
      }),
    );
    expect(result.stop).toBe("done");
    const clone = path.join(dir, "self");
    expect(
      source.git(["show", "factory/demo:alpha.txt"], { cwd: clone }).stdout,
    ).toBe("alpha");
    expect(source.git(["branch", "--list"]).stdout).toBe(liveBranches);
  });
  it("runs the shipped setup and gates with a fake bun from every root", async () => {
    const source = selfSource();
    const dir = umbrellaDir();
    await ensureMultirepoFixture({ dir, selfRepo: source.dir });
    const shipped = yaml.parse(
      fs.readFileSync(path.join(dir, ".factory/repo.yaml"), "utf8"),
    ) as { setup: string[]; gates: { id: string; command: string }[] };
    const setup = shipped.setup[0]!;
    const gateCmd = (id: string) =>
      shipped.gates.find((g) => g.id === id)!.command;
    const fake = fakeBun(makeTmp("fixture-fakebun-"));
    const pkg = path.join(dir, "self/plugins/software-factory");

    // Dummy repo root: gates exit 0 without invoking bun; setup is a no-op.
    for (const dummy of ["dummy-a", "dummy-b"]) {
      for (const id of ["typecheck", "tests"]) {
        const res = runShipped(gateCmd(id), path.join(dir, dummy), fake);
        expect(res.status).toBe(0);
      }
      expect(runShipped(setup, path.join(dir, dummy), fake).status).toBe(0);
    }
    expect(fake.read()).toEqual([]);

    // Self clone root and task parent: both invoke bun inside the self package.
    const expected = [
      `${shellPwd(pkg)} run typecheck`,
      `${shellPwd(pkg)} scripts/run-tests-cached.ts --suite fast`,
    ];
    for (const cwd of [path.join(dir, "self"), dir]) {
      removeFileSync(fake.log);
      for (const id of ["typecheck", "tests"]) {
        expect(runShipped(gateCmd(id), cwd, fake).status).toBe(0);
      }
      expect(fake.read()).toEqual(expected);
    }

    // Setup installs from the self clone root and fails loudly on a failed install.
    removeFileSync(fake.log);
    expect(runShipped(setup, path.join(dir, "self"), fake).status).toBe(0);
    expect(fake.read()).toEqual([
      `${shellPwd(path.join(dir, "self"))} install --cwd plugins/software-factory --frozen-lockfile --silent`,
    ]);
    const failed = runShipped(setup, path.join(dir, "self"), fake, {
      FAKE_BUN_EXIT: "1",
    });
    expect(failed.status).not.toBe(0);
  });
});
