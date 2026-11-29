import { describe, expect, it } from "bun:test";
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

function makeCliRepo(
  extraLimits = "",
  extraRun = "",
  architectSubscription = false,
): {
  repo: TmpRepo;
  goalDir: string;
} {
  const repo = createTmpRepo();
  const base = path.basename(repo.dir);
  const architectAlias = architectSubscription
    ? "  architect: { harness: fake, model: fake-architect, subscription: pool }"
    : "  architect: { harness: fake, model: fake-architect }";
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
    [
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
      ...(extraLimits ? [extraLimits] : []),
      `worktreeRoot: ../${base}-wt`,
      `sessions: { dir: ../${base}-sessions, keepRuns: 1, retention: short }`,
      ...(extraRun ? [extraRun] : []),
      "",
    ].join("\n"),
  );
  repo.commit("factory config");

  const goalDir = path.join(repo.dir, ".factory/artifacts", "demo");
  fs.mkdirSync(path.join(goalDir, "tasks"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "intent.md"), "# Goal\n\nBounds.\n");
  fs.writeFileSync(path.join(goalDir, "class.yaml"), "class: bigger\n");
  return { repo, goalDir };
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
    const { repo, goalDir } = makeCliRepo(
      [
        "  iterations: 4",
        "  planCheckRounds: 5",
        "  wallMinutes: 30",
        "  usd: 12",
        "  subscriptionUse: 9",
        "  infraRetrySeconds: 2",
      ].join("\n"),
      ["onInfra: wait-and-retry", "stopFile: .factory/custom-stop"].join("\n"),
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
      repo.cleanup();
    }
  });
});

describe("CLI launch bounds end-to-end", () => {
  it("enforces --iterations override over run config", async () => {
    const { repo, goalDir } = makeCliRepo("  iterations: 5");
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(goalDir, "plan.md"), "# Plan\n\nEmpty.\n");
          ctx.writeOutcome(outcome({ summary: "plan", decision: "continue" }));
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
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "2"],
        harness,
        repo.dir,
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain("2 iteration(s), stop=iteration-limit");
    } finally {
      repo.cleanup();
    }
  }, 60_000);

  it("enforces --plan-check-rounds override over run config", async () => {
    const { repo, goalDir } = makeCliRepo(
      "  iterations: 2\n  planCheckRounds: 3",
    );
    try {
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
          "demo",
          "--plan-check-rounds",
          "1",
        ],
        harness,
        repo.dir,
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain("2 iteration(s), stop=iteration-limit");
      const checks = harness.calls.filter(
        (call) => fakeTurnIdentity(call).step === "plancheck",
      );
      expect(checks).toHaveLength(3);
      const architects = harness.calls.filter(
        (call) => fakeTurnIdentity(call).step === "architect",
      );
      expect(architects).toHaveLength(2);
    } finally {
      repo.cleanup();
    }
  }, 60_000);

  it("enforces --wall-minutes across iterations, tripping only when the launch total crosses", async () => {
    const { repo, goalDir } = makeCliRepo("  iterations: 2");
    try {
      const clock = { at: Date.now() };
      const harness = continueArchitectHarness(goalDir, {
        onArchitect: () => {
          clock.at += 40_000;
        },
      });
      const res = await runCli(
        ["run", "--repo", repo.dir, "--goal", "demo", "--wall-minutes", "1"],
        harness,
        repo.dir,
        () => clock.at,
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain("2 iteration(s), stop=launch-bound");
      expect(res.out).toContain("launch wall limit 60000ms reached");
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "architect",
        ),
      ).toHaveLength(2);
    } finally {
      repo.cleanup();
    }
  }, 60_000);

  it("enforces --usd across iterations, tripping only when the launch total crosses", async () => {
    const { repo, goalDir } = makeCliRepo("  iterations: 2");
    try {
      const harness = continueArchitectHarness(goalDir, {
        architectCostUsd: 0.75,
      });
      const res = await runCli(
        ["run", "--repo", repo.dir, "--goal", "demo", "--usd", "1"],
        harness,
        repo.dir,
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain("2 iteration(s), stop=launch-bound");
      expect(res.out).toContain("launch USD limit $1.0000 reached");
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "architect",
        ),
      ).toHaveLength(2);
    } finally {
      repo.cleanup();
    }
  }, 60_000);

  it("enforces --subscription-use across iterations, tripping only when the launch total crosses", async () => {
    const { repo, goalDir } = makeCliRepo("  iterations: 2", "", true);
    try {
      const harness = continueArchitectHarness(goalDir);
      const res = await runCli(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          "demo",
          "--subscription-use",
          "2",
        ],
        harness,
        repo.dir,
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain("2 iteration(s), stop=launch-bound");
      expect(res.out).toContain("launch subscription-use limit 2 reached");
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "architect",
        ),
      ).toHaveLength(2);
    } finally {
      repo.cleanup();
    }
  }, 60_000);
});
