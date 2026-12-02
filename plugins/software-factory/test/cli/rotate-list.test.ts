import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { dispatch } from "../../src/cli/dispatch.js";
import {
  resolveGoalPaths,
  resolveLaunchTarget,
} from "../../src/kernel/config.js";
import { loadConfigs } from "../../src/kernel/config/run.js";
import { quotaPoolsPath } from "../../src/kernel/quota-pools.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { resolveRotationList } from "../../src/kernel/rotation-list.js";
import { SLOW_FAST_MODE_STEP } from "../../src/kernel/slow-fast.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { RotationPolicy } from "../../src/kernel/types.js";
import { withTmp } from "../helpers/validate.js";

async function captureDispatch(
  args: string[],
  deps?: Parameters<typeof dispatch>[1],
): Promise<{ code: number; out: string; err: string }> {
  const originalLog = console.log;
  const originalErr = console.error;
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...parts: unknown[]) => out.push(parts.map(String).join(" "));
  console.error = (...parts: unknown[]) =>
    err.push(parts.map(String).join(" "));
  try {
    const code = await dispatch(args, deps);
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalErr;
  }
}

function writeYamlFile(dir: string, rel: string, data: unknown): string {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, yaml.stringify(data), "utf8");
  return file;
}

function fakePolicy(): RotationPolicy {
  return {
    dimensions: [
      {
        id: "impl-harness",
        slug: "FakeHarnesses",
        layer: "run",
        location: "aliases.implementer.harness",
        hold: "rotate",
        values: [
          {
            name: "fake-a",
            fragment: {
              aliases: {
                implementer: { harness: "fake-a", model: "fake/m1" },
              },
            },
          },
          {
            name: "fake-b",
            fragment: {
              aliases: {
                implementer: {
                  harness: "fake-b",
                  model: "fake/m2",
                },
              },
            },
          },
        ],
      },
      {
        id: "impl-model",
        slug: "FakeModel",
        layer: "run",
        location: "aliases.implementer.{model,effort}",
        hold: "rotate",
        values: [
          {
            name: "m1-default",
            fragment: {
              aliases: { implementer: { model: "fake/m1", effort: null } },
            },
          },
          {
            name: "m2-max",
            fragment: {
              aliases: { implementer: { model: "fake/m2", effort: "max" } },
            },
          },
        ],
      },
      {
        id: "sandbox",
        slug: "FakeSandbox",
        layer: "run",
        location: "sandbox",
        hold: "on-evidence",
        values: [
          {
            name: "present",
            fragment: {
              sandbox: { binary: "/usr/bin/fake-box", args: ["--ro"] },
            },
          },
          {
            name: "absent",
            fragment: { sandbox: null },
          },
        ],
      },
      {
        id: "quota-pool",
        slug: "FakeQuota",
        layer: "run",
        location: "aliases.*.subscription, quota",
        hold: "while-pool-exhausted",
        values: [
          {
            name: "normal",
            fragment: { aliases: { implementer: { subscription: null } } },
          },
          {
            name: "pool-exhausted",
            fragment: { aliases: { implementer: { subscription: "pool-b" } } },
          },
        ],
      },
      {
        id: "slow-fast-gate",
        slug: "FastSlowRotate",
        layer: "run",
        location: "slowFastGate.mode",
        hold: "rotate",
        values: [
          { name: "off", fragment: { slowFastGate: { mode: "off" } } },
          { name: "steer", fragment: { slowFastGate: { mode: "steer" } } },
          {
            name: "separate",
            fragment: { slowFastGate: { mode: "separate" } },
          },
        ],
      },
      {
        id: "architect-flow",
        slug: "SelfBuildArchitectFlowRotation",
        layer: "process",
        location: "architecture.flows",
        hold: "kernel",
        values: [{ name: "even" }, { name: "odd" }],
      },
      {
        id: "allow-parallel-architect-flows",
        slug: "ParallelArchitectFlows",
        layer: "process",
        location:
          ".factory/process.yaml (hierarchy.allowParallelArchitectFlows)",
        hold: "on-evidence",
        values: [{ name: "off" }, { name: "on" }],
      },
      {
        id: "warm-starts",
        slug: "GatedWarmStarts",
        layer: "process",
        location: "unconfigured (GatedWarmStarts)",
        hold: "unconfigurable",
        values: [],
      },
      {
        id: "repo-mode",
        slug: "MultiRepoProjectsDogFeed",
        layer: "launch",
        location: "--repo",
        hold: "rotate",
        values: [
          { name: "single", target: "." },
          { name: "multi", target: "../fake-multi" },
        ],
      },
    ],
    order: ["impl-harness", "impl-model", "slow-fast-gate", "repo-mode"],
    relativeCost: { implementer: 2 },
  };
}

function registerHelpAndStubTests(): void {
  it("prints every subcommand and its flags in factory rotate --help and <sub> --help", async () => {
    const rootHelp = await captureDispatch(["rotate", "--help"]);
    expect(rootHelp.code).toBe(0);
    expect(rootHelp.err).toBe("");
    const expectedLines: Array<[string, string]> = [
      [
        "list",
        "factory rotate list --policy <f> --run-config <f> [--repo <r>]",
      ],
      [
        "propose",
        "factory rotate propose --policy <f> --run-config <f> --journal <LOG.md>",
      ],
      [
        "render",
        "factory rotate render --policy <f> --run-config <f> --journal <LOG.md> --out <f> [--probe]",
      ],
      [
        "record",
        "factory rotate record --policy <f> --repo <r> --goal <g> --launch <runId> --journal <LOG.md>",
      ],
      ["fixture", "factory rotate fixture multirepo --dir <path>"],
    ];
    for (const [, line] of expectedLines) {
      expect(rootHelp.out).toContain(line);
    }

    for (const [sub, synopsis] of expectedLines) {
      const subHelp = await captureDispatch(["rotate", sub, "--help"]);
      expect(subHelp.code).toBe(0);
      expect(subHelp.err).toBe("");
      expect(subHelp.out).toContain(synopsis);
    }
  });

  it("exits non-zero with 'not implemented' on unbuilt subcommands and rejects unknown ones", async () => {
    for (const sub of ["propose", "render", "record", "fixture"]) {
      const res = await captureDispatch(["rotate", sub]);
      expect(res.code).toBe(1);
      expect(res.err).toContain("not implemented");
    }

    const unknown = await captureDispatch(["rotate", "bogus"]);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('unknown rotate subcommand "bogus"');

    const unknownHelp = await captureDispatch(["rotate", "bogus", "--help"]);
    expect(unknownHelp.code).toBe(1);
    expect(unknownHelp.err).toContain('unknown rotate subcommand "bogus"');

    const missingSub = await captureDispatch(["rotate"]);
    expect(missingSub.code).toBe(1);
    expect(missingSub.err).toContain("rotate requires a subcommand");
  });
}

function registerListResolutionTests(): void {
  it(
    "resolves extends chains, custom mismatches, kernel sources, allowParallel and warm starts",
    withTmp(async (root) => {
      const repoDir = path.join(root, "repo");
      fs.mkdirSync(repoDir, { recursive: true });
      const policyFile = writeYamlFile(root, "policy.yaml", fakePolicy());
      writeYamlFile(root, "run/base.yaml", {
        aliases: {
          implementer: {
            harness: "fake-b",
            model: "fake/m2",
            effort: "max",
          },
        },
        sandbox: { binary: "/usr/bin/fake-box", args: ["--ro"] },
        slowFastGate: { mode: ["off", "steer", "separate"] },
        worktreeRoot: path.join(root, "wt"),
        sessions: { dir: path.join(root, "sessions"), retention: "short" },
      });
      const childFile = writeYamlFile(root, "run/child.yaml", {
        extends: "base.yaml",
        aliases: {
          implementer: {
            harness: "fake-a",
            model: "fake/m1",
            effort: null,
          },
        },
        sandbox: null,
      });

      const res = await captureDispatch([
        "rotate",
        "list",
        "--policy",
        policyFile,
        "--run-config",
        childFile,
        "--repo",
        repoDir,
      ]);
      expect(res.code).toBe(0);
      expect(res.err).toBe("");

      expect(res.out).toContain("impl-harness  layer=run  hold=rotate");
      expect(res.out).toContain("location: aliases.implementer.harness");
      expect(res.out).toContain("values:   fake-a, fake-b");
      expect(res.out).toContain("current:  fake-a");

      expect(res.out).toContain("impl-model  layer=run  hold=rotate");
      expect(res.out).toContain("current:  m1-default");

      expect(res.out).toContain("sandbox  layer=run  hold=on-evidence");
      expect(res.out).toContain("current:  absent");

      expect(res.out).toContain("slow-fast-gate  layer=run  hold=rotate");
      expect(res.out).toContain("current:  none recorded");
      expect(res.out).toContain(
        "detail:   source: kernel resolveSlowFastMode [off, steer, separate]",
      );

      expect(res.out).toContain("architect-flow  layer=process  hold=kernel");
      expect(res.out).toContain(
        "current:  kernel-rotated (no per-launch value)",
      );
      expect(res.out).toContain("source: kernel iteration parity");

      expect(res.out).toContain(
        "allow-parallel-architect-flows  layer=process  hold=on-evidence",
      );
      expect(res.out).toContain("current:  off");
      expect(res.out).toContain(
        "detail:   held fixed at off (process layer; render never writes it)",
      );

      expect(res.out).toContain(
        "warm-starts  layer=process  hold=unconfigurable",
      );
      expect(res.out).toContain("values:   (none)");
      expect(res.out).toContain("current:  no config value");

      expect(res.out).toContain("repo-mode  layer=launch  hold=rotate");
      expect(res.out).toContain("current:  single");

      // Unmatched fragment reports `custom`.
      const customFile = writeYamlFile(root, "run/custom.yaml", {
        extends: "base.yaml",
        aliases: {
          implementer: {
            harness: "fake-b",
            model: "fake/m2",
            effort: "low",
          },
        },
        sandbox: { binary: "/usr/bin/other-box", args: [] },
      });
      const customReport = await resolveRotationList({
        policyPath: policyFile,
        runConfigPath: customFile,
        repo: repoDir,
      });
      const byId = Object.fromEntries(
        customReport.dimensions.map((dim) => [dim.id, dim]),
      );
      expect(byId["impl-harness"]?.current).toBe("fake-b");
      expect(byId["impl-model"]?.current).toBe("custom");
      expect(byId.sandbox?.current).toBe("custom");
    }),
  );

  it(
    "reads slowFastGate from the last recorded mode and quota from persisted pool state read-only",
    withTmp(async (root) => {
      const repoDir = path.join(root, "repo");
      fs.mkdirSync(repoDir, { recursive: true });
      const policyFile = writeYamlFile(root, "policy.yaml", fakePolicy());
      const sessionsDir = path.join(root, "sessions");
      const runFile = writeYamlFile(root, "run.yaml", {
        aliases: {
          implementer: { harness: "fake-a", model: "fake/m1" },
        },
        slowFastGate: { mode: ["off", "steer", "separate"] },
        worktreeRoot: path.join(root, "wt"),
        sessions: { dir: sessionsDir, retention: "short" },
      });

      const target = resolveLaunchTarget(repoDir);
      const configs = loadConfigs(target, { runConfigPath: runFile });
      const paths = resolveGoalPaths(configs, target, "demo-goal");
      const store = createFolderStore(
        paths.goalDir,
        undefined,
        configs.process.taskTypes,
        undefined,
        paths.recordsDir,
      );
      await store.appendRecord(scriptMeta(0, SLOW_FAST_MODE_STEP), {
        ok: true,
        slowFastMode: "off",
      });
      await store.appendRecord(scriptMeta(0, SLOW_FAST_MODE_STEP), {
        ok: true,
        slowFastMode: "steer",
      });

      const now = Date.UTC(2026, 0, 1, 12, 0, 0);
      const poolsFile = quotaPoolsPath({ sessionsDir });
      fs.mkdirSync(path.dirname(poolsFile), { recursive: true });
      fs.writeFileSync(
        poolsFile,
        yaml.stringify({
          pools: {
            "pool-a": { resetAt: new Date(now + 60_000).toISOString() },
            "pool-old": { resetAt: new Date(now - 60_000).toISOString() },
          },
        }),
        "utf8",
      );
      const beforeText = fs.readFileSync(poolsFile, "utf8");

      const report = await resolveRotationList({
        policyPath: policyFile,
        runConfigPath: runFile,
        repo: repoDir,
        now: () => now,
      });
      const byId = Object.fromEntries(
        report.dimensions.map((dim) => [dim.id, dim]),
      );
      expect(byId["slow-fast-gate"]?.current).toBe("steer");
      expect(byId["slow-fast-gate"]?.detail).toContain("resolveSlowFastMode");
      expect(byId["quota-pool"]?.current).toBe("pool-exhausted");
      expect(byId["quota-pool"]?.detail).toContain("pool-a");
      expect(byId["quota-pool"]?.detail).not.toContain("pool-old");
      // Persisted pool state must stay read-only.
      expect(fs.readFileSync(poolsFile, "utf8")).toBe(beforeText);

      // Once all pool latches expire, quota resolves back to normal.
      const afterReset = await resolveRotationList({
        policyPath: policyFile,
        runConfigPath: runFile,
        repo: repoDir,
        now: () => now + 120_000,
      });
      const afterById = Object.fromEntries(
        afterReset.dimensions.map((dim) => [dim.id, dim]),
      );
      expect(afterById["quota-pool"]?.current).toBe("normal");
    }),
  );

  it(
    "resolves scalar slowFastGate, multirepo target, process override and missing-input errors",
    withTmp(async (root) => {
      const multiDir = path.join(root, "fake-multi");
      fs.mkdirSync(path.join(multiDir, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(multiDir, ".factory", "repos.xml"),
        "<manifest></manifest>\n",
        "utf8",
      );
      writeYamlFile(multiDir, ".factory/repo.yaml", {
        gitBackEnd: { name: "repo-xml", layout: ".factory/repos.xml" },
      });
      writeYamlFile(multiDir, ".factory/process.yaml", {
        hierarchy: { allowParallelArchitectFlows: true },
      });
      const policyFile = writeYamlFile(root, "policy.yaml", fakePolicy());
      const runFile = writeYamlFile(root, "run.yaml", {
        aliases: { implementer: { harness: "fake-a", model: "fake/m1" } },
        slowFastGate: { mode: "separate" },
      });

      const report = await resolveRotationList({
        policyPath: policyFile,
        runConfigPath: runFile,
        repo: multiDir,
      });
      const byId = Object.fromEntries(
        report.dimensions.map((dim) => [dim.id, dim]),
      );
      expect(byId["slow-fast-gate"]?.current).toBe("separate");
      expect(byId["repo-mode"]?.current).toBe("multi");
      expect(byId["allow-parallel-architect-flows"]?.current).toBe("on");

      const missingRun = await captureDispatch([
        "rotate",
        "list",
        "--policy",
        policyFile,
        "--run-config",
        path.join(root, "nope.yaml"),
      ]);
      expect(missingRun.code).toBe(1);
      expect(missingRun.err).toContain("run config not found");

      const missingFlag = await captureDispatch([
        "rotate",
        "list",
        "--policy",
        policyFile,
      ]);
      expect(missingFlag.code).toBe(1);
      expect(missingFlag.err).toContain("requires --run-config");
    }),
  );
}

describe("factory rotate", () => {
  registerHelpAndStubTests();
  registerListResolutionTests();
});
