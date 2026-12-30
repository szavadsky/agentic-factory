import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliDeps } from "../../src/cli/dispatch.js";
import { dispatch } from "../../src/cli/dispatch.js";
import { getRunLockPath } from "../../src/kernel/lock.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import {
  loadConfigs,
  resolveLaunchTarget,
  resolveRoots,
} from "../../src/kernel/config.js";
import {
  fixture,
  IMPL_MODEL,
  policyOf,
  priceSource,
} from "../helpers/rotate-fixture.js";
import { withTmp } from "../helpers/validate.js";
import { setupRepoFixture } from "./rotate-record-helpers.js";

async function runWith(
  args: string[],
  deps: CliDeps = {},
): Promise<{ code: number; out: string; err: string }> {
  const orig = {
    log: console.log,
    error: console.error,
    warn: console.warn,
  };
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...parts: unknown[]) => out.push(parts.map(String).join(" "));
  console.error = (...parts: unknown[]) =>
    err.push(parts.map(String).join(" "));
  console.warn = (...parts: unknown[]) => err.push(parts.map(String).join(" "));
  try {
    const code = await dispatch(["rotate", ...args], {
      priceSource: priceSource(),
      ...deps,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    Object.assign(console, orig);
  }
}

function renderArgs(
  f: ReturnType<typeof fixture>,
  extra: string[] = [],
): string[] {
  return [
    "render",
    "--policy",
    f.policy,
    "--run-config",
    f.base,
    "--journal",
    f.journal,
    "--repo",
    f.repo,
    "--out",
    f.out,
    ...extra,
  ];
}

/** Writes a live-holder lock for `goal`, the way a running launch would. */
function holdLock(repo: string, runConfigPath: string, goal: string): string {
  const target = resolveLaunchTarget(repo);
  const configs = loadConfigs(target, { runConfigPath });
  const runtimeDir = path.join(
    resolveRoots(configs, target).worktreeRoot,
    ".factory-runtime",
  );
  const lock = getRunLockPath(target.root, `goal-${goal}`, { runtimeDir });
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(
    lock,
    JSON.stringify({
      pid: process.pid,
      host: os.hostname(),
      start: new Date().toISOString(),
    }),
  );
  return lock;
}

describe("rotate launch guard", () => {
  it(
    "refuses render while a run holds the lock and writes nothing",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL]));
      holdLock(f.repo, f.base, "demo");
      const res = await runWith(renderArgs(f));
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("a run is in progress");
      expect(fs.existsSync(f.out)).toBe(false);
    }),
  );

  it(
    "refuses record while a run holds the lock and appends nothing",
    withTmp(async (root) => {
      const fx = setupRepoFixture(root);
      const journalBefore = fs.existsSync(fx.journalPath)
        ? fs.readFileSync(fx.journalPath, "utf8")
        : "";
      holdLock(fx.repoDir, fx.runConfigPath, "demo");
      const res = await runWith([
        "record",
        "--policy",
        fx.policyPath,
        "--repo",
        fx.repoDir,
        "--goal",
        "demo",
        "--launch",
        "launch-1",
        "--journal",
        fx.journalPath,
        "--run-config",
        fx.runConfigPath,
      ]);
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("a run is in progress");
      const journalAfter = fs.existsSync(fx.journalPath)
        ? fs.readFileSync(fx.journalPath, "utf8")
        : "";
      expect(journalAfter).toBe(journalBefore);
    }),
  );

  it(
    "refuses an --out inside the goal worktree root",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL]));
      const target = resolveLaunchTarget(f.repo);
      const configs = loadConfigs(target, { runConfigPath: f.base });
      const out = path.join(
        resolveRoots(configs, target).worktreeRoot,
        "child.yaml",
      );
      const res = await runWith([...renderArgs(f).slice(0, -2), "--out", out]);
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("inside the goal worktree root");
      expect(fs.existsSync(out)).toBe(false);
    }),
  );

  it(
    "keeps list and propose allowed while a run holds the lock",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL]));
      holdLock(f.repo, f.base, "demo");
      const list = await runWith([
        "list",
        "--policy",
        f.policy,
        "--run-config",
        f.base,
        "--repo",
        f.repo,
      ]);
      expect(list.code).toBe(0);
      const propose = await runWith([
        "propose",
        "--policy",
        f.policy,
        "--run-config",
        f.base,
        "--journal",
        f.journal,
        "--repo",
        f.repo,
      ]);
      expect(propose.code).toBe(0);
    }),
  );
});

describe("rotate render --probe", () => {
  it(
    "warns and still renders when a fake probe leg's auth fails",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL]));
      const res = await runWith(renderArgs(f, ["--probe"]), {
        harnesses: {
          worker: new FakeHarness({
            id: "worker",
            probe: { effort: ["max"] },
            auth: () => ({ ok: false, details: "no credentials" }),
          }),
        },
      });
      expect(res.code).toBe(0);
      expect(res.err).toContain("leg probe warning");
      expect(res.err).toContain("no credentials");
      expect(fs.existsSync(f.out)).toBe(true);
    }),
  );

  it(
    "refuses the render when a fake probe leg reports a missing credential",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL]));
      const res = await runWith(renderArgs(f, ["--probe"]), {
        harnesses: {
          worker: new FakeHarness({
            id: "worker",
            probe: { effort: ["max"] },
            auth: () => ({
              ok: false,
              details: "No active credential found",
              fault: "config",
            }),
          }),
        },
      });
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("leg probe");
      expect(res.err).toContain("No active credential");
      expect(fs.existsSync(f.out)).toBe(false);
    }),
  );

  it(
    "warns and still renders when a fake probe leg reports a transient fault",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL]));
      const res = await runWith(renderArgs(f, ["--probe"]), {
        harnesses: {
          worker: new FakeHarness({
            id: "worker",
            probe: { effort: ["max"] },
            auth: () => ({
              ok: false,
              details: "Unauthorized: invalid api key",
              fault: "transient",
            }),
          }),
        },
      });
      expect(res.code).toBe(0);
      expect(res.err).toContain("leg probe warning");
      expect(fs.existsSync(f.out)).toBe(true);
    }),
  );

  it(
    "refuses the render when the injected binaries mark the harness binary missing",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL]));
      const res = await runWith(renderArgs(f, ["--probe"]), {
        harnesses: {
          worker: new FakeHarness({ id: "worker", probe: { effort: ["max"] } }),
        },
        binaries: { worker: undefined },
      });
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("leg probe");
      expect(res.err).toContain('binary "worker" is not executable');
      expect(fs.existsSync(f.out)).toBe(false);
    }),
  );

  it(
    "refuses the render when the harness probe does not list the model",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL]));
      const res = await runWith(renderArgs(f, ["--probe"]), {
        harnesses: {
          worker: Object.assign(new FakeHarness({ id: "worker" }), {
            probe: async () => ({ listed: false, available: [], effort: null }),
          }),
        },
      });
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("leg probe");
      expect(res.err).toContain('model "other-model" is not listed');
      expect(fs.existsSync(f.out)).toBe(false);
    }),
  );

  it(
    "refuses the render when the fake probe effort surface does not cover the configured effort",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL]));
      const res = await runWith(renderArgs(f, ["--probe"]), {
        harnesses: {
          worker: new FakeHarness({ id: "worker", probe: { effort: ["low"] } }),
        },
      });
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("leg probe");
      expect(res.err).toContain('effort "max" is not supported');
      expect(fs.existsSync(f.out)).toBe(false);
    }),
  );

  it(
    "renders when every fake probe leg passes",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL]));
      const res = await runWith(renderArgs(f, ["--probe"]), {
        harnesses: {
          worker: new FakeHarness({ id: "worker", probe: { effort: ["max"] } }),
        },
      });
      expect(res.code).toBe(0);
      expect(fs.existsSync(f.out)).toBe(true);
    }),
  );
});
