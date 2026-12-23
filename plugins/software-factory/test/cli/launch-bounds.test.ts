import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { dispatch, parseCliArgs } from "../../src/cli/dispatch.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import {
  loadConfigs,
  resolveStopFile,
  toLimits,
} from "../../src/kernel/config.js";
import { testPriceSource } from "../helpers/price-source.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { scriptKernelRoleFallbacks } from "../kernel/fake-defaults.js";

function outcome(value: Record<string, unknown>) {
  return { status: "done", summary: "ok", concerns: [], forward: [], ...value };
}

function boundsRunYaml(
  base: string,
  opts: {
    extraLimits?: string;
    extraRun?: string;
    architectSubscription?: boolean;
  } = {},
): string {
  const architectAlias = opts.architectSubscription
    ? "  architect: { harness: fake, model: fake-architect, subscription: pool }"
    : "  architect: { harness: fake, model: fake-architect }";
  return [
    "aliases:",
    architectAlias,
    "  pm: { harness: fake, model: fake-pm }",
    "  digest: { harness: fake, model: fake-digest }",
    "  implementer: { harness: fake, model: fake-impl, subscription: pool }",
    "  implementer-b: { harness: fake, model: fake-impl-b }",
    "  researcher: { harness: fake, model: fake-research }",
    "  reviewer: { harness: fake, model: fake-review }",
    "  qa: { harness: fake, model: fake-qa }",
    "  steward: { harness: fake, model: fake-steward }",
    "  plan-checker: { harness: fake, model: fake-check }",
    "  intent: { harness: fake, model: fake-intent }",
    "  plan-reviewer: { harness: fake, model: fake-plan-review }",
    "  pack-preparer: { harness: fake, model: fake-pack-prep }",
    "semaphores:",
    "  - { name: overall, max: 1 }",
    "  - { name: pool, max: 1 }",
    "limits:",
    "  overallSemaphore: overall",
    ...(opts.extraLimits ? [opts.extraLimits] : []),
    `worktreeRoot: ../${base}-wt`,
    `sessions: { dir: ../${base}-sessions, keepRuns: 1, retention: short }`,
    ...(opts.extraRun ? [opts.extraRun] : []),
    "",
  ].join("\n");
}

// One repo for every launch below; each `it` launches into its own goal. The
// shared config is the union the launches need: iterations 5 and rounds 3 so
// the override case still proves its CLI flags win, and a subscription
// architect so the subscription-use case trips on it.
let repo: TmpRepo;

beforeAll(() => {
  repo = createTmpRepo();
  const base = path.basename(repo.dir);
  repo.writeFile(
    ".factory/repo.yaml",
    yaml.stringify({
      baseBranch: "main",
      artifactRoot: ".factory/artifacts",
      gates: [{ id: "ok", command: "true" }],
    }),
  );
  repo.writeFile(
    ".factory/run.yaml",
    boundsRunYaml(base, {
      extraLimits: "  iterations: 5\n  planCheckRounds: 3",
      architectSubscription: true,
    }),
  );
  repo.commit("factory config");
});

afterAll(() => {
  repo.cleanup();
});

function makeGoal(name: string): string {
  const goalDir = path.join(repo.dir, ".factory/artifacts", name);
  fs.mkdirSync(path.join(goalDir, "tasks"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "intent.md"), "# Goal\n\nBounds.\n");
  fs.writeFileSync(path.join(goalDir, "class.yaml"), "class: bigger\n");
  return goalDir;
}

async function runCli(
  args: string[],
  harness: FakeHarness,
  repoDir: string,
  now?: () => number,
): Promise<{ code: number; out: string }> {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...items: unknown[]) =>
    lines.push(items.map(String).join(" "));
  try {
    const code = await dispatch(args, {
      harnesses: { fake: harness },
      priceSource: testPriceSource(repoDir),
      now,
    });
    return { code, out: lines.join("\n") };
  } finally {
    console.log = original;
  }
}

function continueArchitectHarness(
  goalDir: string,
  opts: { architectCostUsd?: number; onArchitect?: () => void } = {},
): FakeHarness {
  const harness = new FakeHarness({ id: "fake" });
  let passes = 0;
  harness.script(
    (req, ctx) => {
      passes += 1;
      fs.writeFileSync(
        path.join(goalDir, "plan.md"),
        `# Plan\n\nEmpty.\n\nArchitect pass ${passes}.\n`,
      );
      opts.onArchitect?.();
      ctx.writeOutcome(outcome({ summary: "continue", decision: "continue" }));
      return fakeTurnResult(req, {
        ...(opts.architectCostUsd !== undefined
          ? { usage: { costUsd: opts.architectCostUsd } }
          : {}),
      });
    },
    {
      when: (req) => fakeTurnIdentity(req).step === "architect",
      fallback: true,
    },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no tasks" }));
      return fakeTurnResult(req);
    },
    { when: (req) => fakeTurnIdentity(req).step === "pm", fallback: true },
  );
  scriptKernelRoleFallbacks(harness);
  return harness;
}

describe("CLI launch bounds parsing and config defaults", () => {
  it("parses every launch bound, infra mode and stop-file flag", () => {
    const parsed = parseCliArgs([
      "run",
      "--repo",
      "/tmp/repo",
      "--goal",
      "demo",
      "--iterations=3",
      "--plan-check-rounds",
      "4",
      "--wall-minutes",
      "12.5",
      "--usd=2.75",
      "--subscription-use",
      "8",
      "--on-infra",
      "wait-and-retry",
      "--stop-file",
      "/tmp/stop",
    ]);
    expect(parsed).toEqual({
      command: "run",
      repo: "/tmp/repo",
      goal: "demo",
      iterations: 3,
      planCheckRounds: 4,
      wallMinutes: 12.5,
      usd: 2.75,
      subscriptionUse: 8,
      onInfra: "wait-and-retry",
      stopFile: "/tmp/stop",
      help: false,
      version: false,
    });
  });

  it("rejects invalid launch bound values and infra modes", () => {
    expect(() => parseCliArgs(["run", "--plan-check-rounds", "0"])).toThrow(
      /--plan-check-rounds/,
    );
    expect(() => parseCliArgs(["run", "--wall-minutes", "-2"])).toThrow(
      /--wall-minutes/,
    );
    expect(() => parseCliArgs(["run", "--usd", "0"])).toThrow(/--usd/);
    expect(() => parseCliArgs(["run", "--subscription-use", "1.5"])).toThrow(
      /--subscription-use/,
    );
    expect(() => parseCliArgs(["run", "--on-infra", "retry"])).toThrow(
      /--on-infra/,
    );
    expect(() => parseCliArgs(["run", "--stop-file="])).toThrow(/--stop-file/);
  });

  it("uses run-config defaults and lets CLI options override them", () => {
    // The custom run config this pins is swapped in over the shared repo's
    // and restored, so the case keeps its assertions without its own repo.
    const goalDir = makeGoal("bounds-config");
    const runYamlPath = path.join(repo.dir, ".factory/run.yaml");
    const sharedRunYaml = fs.readFileSync(runYamlPath, "utf8");
    repo.writeFile(
      ".factory/run.yaml",
      boundsRunYaml(path.basename(repo.dir), {
        extraLimits: [
          "  iterations: 4",
          "  planCheckRounds: 5",
          "  wallMinutes: 30",
          "  usd: 12",
          "  subscriptionUse: 9",
          "  infraRetrySeconds: 2",
          "  infraWaitSeconds: 42",
        ].join("\n"),
        extraRun: [
          "onInfra: wait-and-retry",
          "stopFile: .factory/custom-stop",
        ].join("\n"),
      }),
    );
    try {
      const fromConfig = loadConfigs(repo.dir);
      expect(fromConfig.run.onInfra).toBe("wait-and-retry");
      expect(toLimits(fromConfig)).toMatchObject({
        iterations: 4,
        planCheckRounds: 5,
        launchWallMs: 30 * 60_000,
        usd: 12,
        subscriptionUse: 9,
        infraRetryMs: 2_000,
        infraWaitMs: 42_000,
      });
      expect(
        resolveStopFile(repo.dir, goalDir, undefined, fromConfig.run.stopFile),
      ).toBe(path.join(repo.dir, ".factory/custom-stop"));
      expect(resolveStopFile(repo.dir, goalDir, undefined, undefined)).toBe(
        path.join(goalDir, "STOP"),
      );

      const overridden = loadConfigs(repo.dir, {
        iterations: 2,
        planCheckRounds: 1,
        wallMinutes: 5,
        usd: 3.5,
        subscriptionUse: 4,
        onInfra: "stop",
      });
      expect(overridden.run.onInfra).toBe("stop");
      expect(toLimits(overridden)).toMatchObject({
        iterations: 2,
        planCheckRounds: 1,
        launchWallMs: 5 * 60_000,
        usd: 3.5,
        subscriptionUse: 4,
      });
    } finally {
      repo.writeFile(".factory/run.yaml", sharedRunYaml);
    }
  });

  it("defaults onInfra to wait-and-retry when the run config omits it", () => {
    const runYamlPath = path.join(repo.dir, ".factory/run.yaml");
    const sharedRunYaml = fs.readFileSync(runYamlPath, "utf8");
    repo.writeFile(".factory/run.yaml", boundsRunYaml(path.basename(repo.dir)));
    try {
      const configs = loadConfigs(repo.dir);
      expect(configs.run.onInfra).toBe("wait-and-retry");
      expect(toLimits(configs).infraWaitMs).toBeUndefined();
    } finally {
      repo.writeFile(".factory/run.yaml", sharedRunYaml);
    }
  });
});

describe("CLI launch bounds end-to-end", () => {
  it("enforces --iterations and --plan-check-rounds overrides over run config", async () => {
    // Shared launch: "enforces --iterations override over run config" (the
    // code-3 + "2 iteration(s), 0 epic consult(s), stop=iteration-limit" lines proving the 5->2
    // override) rides this launch; the rounds assertions below prove 3->1.
    const goalDir = makeGoal("bounds-rounds");
    {
      fs.writeFileSync(path.join(goalDir, "plan.md"), "# Plan\n\n## ghost\n");
      fs.writeFileSync(
        path.join(goalDir, "tasks", "blocked.md"),
        [
          "---",
          "slug: blocked",
          "title: Blocked",
          "type: development",
          "deps: [ghost]",
          "scope: [blocked.txt]",
          "source: Plan",
          "---",
          "Create blocked.txt.",
          "",
        ].join("\n"),
      );
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "checked",
              planCheck: { verdict: "progress", evidence: [], followUps: [] },
            }),
          );
          return fakeTurnResult(req);
        },
        {
          when: (req) => fakeTurnIdentity(req).step === "plancheck",
          fallback: true,
        },
      );
      let architectPasses = 0;
      harness.script(
        (req, ctx) => {
          architectPasses += 1;
          fs.writeFileSync(
            path.join(goalDir, "plan.md"),
            `# Plan\n\n## ghost\n\nArchitect pass ${architectPasses}.\n`,
          );
          ctx.writeOutcome(
            outcome({ summary: "continue", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        {
          when: (req) => fakeTurnIdentity(req).step === "architect",
          fallback: true,
        },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "no tasks" }));
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "pm", fallback: true },
      );
      scriptKernelRoleFallbacks(harness);

      const res = await runCli(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          "bounds-rounds",
          "--iterations",
          "2",
          "--plan-check-rounds",
          "1",
        ],
        harness,
        repo.dir,
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain(
        "2 iteration(s), 0 epic consult(s), stop=iteration-limit",
      );
      const checks = harness.calls.filter(
        (call) => fakeTurnIdentity(call).step === "plancheck",
      );
      expect(checks).toHaveLength(3);
      const architects = harness.calls.filter(
        (call) => fakeTurnIdentity(call).step === "architect",
      );
      expect(architects).toHaveLength(2);
    }
  }, 180_000);

  it("enforces --wall-minutes across iterations, tripping only when the launch total crosses", async () => {
    const goalDir = makeGoal("bounds-wall");
    {
      const clock = { at: Date.now() };
      const harness = continueArchitectHarness(goalDir, {
        onArchitect: () => {
          clock.at += 40_000;
        },
      });
      const res = await runCli(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          "bounds-wall",
          "--iterations",
          "2",
          "--wall-minutes",
          "1",
        ],
        harness,
        repo.dir,
        () => clock.at,
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain(
        "2 iteration(s), 0 epic consult(s), stop=launch-bound",
      );
      expect(res.out).toContain("launch wall limit 60000ms reached");
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "architect",
        ),
      ).toHaveLength(2);
      const summary = fs.readFileSync(
        path.join(goalDir, "iterations/2/summary.md"),
        "utf8",
      );
      expect(summary).toContain("launch wall limit 60000ms reached");
    }
  }, 180_000);

  it("enforces --usd across iterations, tripping only when the launch total crosses", async () => {
    const goalDir = makeGoal("bounds-usd");
    {
      const harness = continueArchitectHarness(goalDir, {
        architectCostUsd: 0.75,
      });
      const res = await runCli(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          "bounds-usd",
          "--iterations",
          "2",
          "--usd",
          "1",
        ],
        harness,
        repo.dir,
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain(
        "2 iteration(s), 0 epic consult(s), stop=launch-bound",
      );
      expect(res.out).toContain("launch USD limit $1.0000 reached");
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "architect",
        ),
      ).toHaveLength(2);
    }
  }, 180_000);

  it("enforces --subscription-use across iterations, tripping only when the launch total crosses", async () => {
    // The architect subscription this trips on comes from the shared
    // repo's run config; the launch below is otherwise unchanged.
    const goalDir = makeGoal("bounds-sub");
    {
      const harness = continueArchitectHarness(goalDir);
      const res = await runCli(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          "bounds-sub",
          "--iterations",
          "2",
          "--subscription-use",
          "2",
        ],
        harness,
        repo.dir,
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain(
        "2 iteration(s), 0 epic consult(s), stop=launch-bound",
      );
      expect(res.out).toContain("launch subscription-use limit 2 reached");
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "architect",
        ),
      ).toHaveLength(2);
    }
  }, 180_000);
});
