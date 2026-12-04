import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { dispatch } from "../../src/cli/dispatch.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { testPriceSource } from "../helpers/price-source.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { scriptKernelRoleFallbacks } from "../kernel/fake-defaults.js";

function outcome(value: Record<string, unknown>) {
  return { status: "done", summary: "ok", concerns: [], forward: [], ...value };
}

function stopRunYaml(base: string, extraRun = ""): string {
  return [
    "aliases:",
    "  architect: { harness: fake, model: fake-architect }",
    "  pm: { harness: fake, model: fake-pm }",
    "  digest: { harness: fake, model: fake-digest }",
    "  implementer: { harness: fake, model: fake-impl }",
    "  implementer-b: { harness: fake, model: fake-impl-b }",
    "  researcher: { harness: fake, model: fake-research }",
    "  reviewer: { harness: fake, model: fake-review }",
    "  qa: { harness: fake, model: fake-qa }",
    "  steward: { harness: fake, model: fake-steward }",
    "  plan-checker: { harness: fake, model: fake-check }",
    "  intent: { harness: fake, model: fake-intent }",
    "  plan-reviewer: { harness: fake, model: fake-plan-review }",
    "  pack-preparer: { harness: fake, model: fake-pack-prep }",
    "semaphores: [{ name: overall, max: 1 }]",
    "limits: { iterations: 2, overallSemaphore: overall }",
    `worktreeRoot: ../${base}-wt`,
    `sessions: { dir: ../${base}-sessions, keepRuns: 1, retention: short }`,
    ...(extraRun ? [extraRun] : []),
    "",
  ].join("\n");
}

// One repo for every launch below; each `it` launches into its own goal. The
// shared config carries `onInfra: stop` (the default), so the infra case's
// --on-infra flag still proves the CLI override.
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
  repo.writeFile(".factory/run.yaml", stopRunYaml(base, "onInfra: stop"));
  repo.commit("factory config");
});

afterAll(() => {
  repo.cleanup();
});

function makeGoal(name: string): string {
  const goalDir = path.join(repo.dir, ".factory/artifacts", name);
  fs.mkdirSync(path.join(goalDir, "tasks"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "intent.md"), "# Goal\n\nStop.\n");
  fs.writeFileSync(path.join(goalDir, "class.yaml"), "class: bigger\n");
  return goalDir;
}

async function runCli(
  args: string[],
  harness: FakeHarness,
  repoDir: string,
  sleep?: (ms: number) => Promise<void>,
): Promise<{ code: number; out: string }> {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...items: unknown[]) =>
    lines.push(items.map(String).join(" "));
  try {
    const code = await dispatch(args, {
      harnesses: { fake: harness },
      priceSource: testPriceSource(repoDir),
      ...(sleep ? { sleep } : {}),
    });
    return { code, out: lines.join("\n") };
  } finally {
    console.log = original;
  }
}

function scriptPlanAndTasks(
  harness: FakeHarness,
  goalDir: string,
  slugs: string[],
): void {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(
        path.join(goalDir, "plan.md"),
        `# Plan\n\n${slugs.map((s) => `## ${s}\nTask ${s}.`).join("\n\n")}\n`,
      );
      ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
      return fakeTurnResult(req);
    },
    {
      when: (req) => fakeTurnIdentity(req).step === "architect",
      fallback: true,
    },
  );
  harness.script(
    (req, ctx) => {
      const tasksDir = path.join(goalDir, "tasks");
      for (const slug of slugs) {
        const file = path.join(tasksDir, `${slug}.md`);
        if (fs.existsSync(file)) continue;
        fs.writeFileSync(
          file,
          [
            "---",
            `slug: ${slug}`,
            `title: Task ${slug}`,
            "type: development",
            "deps: []",
            `scope: [${slug}.txt]`,
            "source: Plan",
            "---",
            `Create ${slug}.txt.`,
            `Done when: ${slug}.txt exists.`,
            "",
          ].join("\n"),
        );
      }
      ctx.writeOutcome(outcome({ summary: "filed tasks" }));
      return fakeTurnResult(req);
    },
    { when: (req) => fakeTurnIdentity(req).step === "pm", fallback: true },
  );
}

describe("CLI stop-file scenario", () => {
  it("runs zero turns when --stop-file pre-exists, then finishes an in-flight turn once STOP appears", async () => {
    // Shared launches: phase 1 is "launches zero agent turns when --stop-file
    // already exists" on this goal while it is still pristine; its custom stop
    // file is removed before phase 2, which is "finishes an in-flight turn
    // gracefully and starts no new agentic launches once STOP exists".
    const goalDir = makeGoal("stop-impl");
    {
      const stopPath = path.join(goalDir, "custom.stop");
      fs.writeFileSync(stopPath, "halt\n", "utf8");
      const harness = new FakeHarness({ id: "fake" });

      const res = await runCli(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          "stop-impl",
          "--stop-file",
          stopPath,
        ],
        harness,
        repo.dir,
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain("0 iteration(s), stop=stop-file");
      expect(harness.calls).toHaveLength(0);
      fs.rmSync(stopPath);
    }
    {
      const harness = new FakeHarness({ id: "fake" });
      scriptPlanAndTasks(harness, goalDir, ["a", "b"]);
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(goalDir, "STOP"), "pause\n", "utf8");
          fs.writeFileSync(path.join(req.cwd!, "a.txt"), "a\n", "utf8");
          ctx.writeOutcome(
            outcome({
              summary: "a implemented",
              changeSummary: "a implemented",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "implement" },
      );
      scriptKernelRoleFallbacks(harness);

      const res = await runCli(
        ["run", "--repo", repo.dir, "--goal", "stop-impl"],
        harness,
        repo.dir,
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain("stop=stop-file");
      const called = harness.calls.map((c) => {
        const id = fakeTurnIdentity(c);
        return id.slug ? `${id.slug}:${id.step ?? ""}` : (id.step ?? "");
      });
      expect(called.at(-1)).toBe("a:implement");
      expect(
        called.filter((c) => c.startsWith("a:") || c.startsWith("b:")),
      ).toEqual(["a:implement"]);
      const recordsDir = resolveGoalPaths(
        loadConfigs(repo.dir),
        repo.dir,
        "stop-impl",
      ).recordsDir;
      const records = await createFolderStore(
        goalDir,
        undefined,
        {},
        undefined,
        recordsDir,
      ).listRecords();
      const aRecords = records.filter(
        (r) =>
          r.slug === "a" && (r.step === "implement" || r.step === "commit"),
      );
      expect(aRecords.some((r) => r.step === "implement")).toBe(true);
      expect(aRecords.some((r) => r.ok === false)).toBe(false);
      expect(records.some((r) => r.step === "park")).toBe(false);
      expect(records.some((r) => r.step === "containment")).toBe(false);
    }
  }, 60_000);

  it("stops at the iteration-2 plan check before launching more role turns", async () => {
    const goalDir = makeGoal("stop-check");
    {
      fs.writeFileSync(path.join(goalDir, "plan.md"), "# Plan\n\nEmpty.\n");
      const harness = new FakeHarness({ id: "fake" });
      let architectPasses = 0;
      harness.script(
        (req, ctx) => {
          architectPasses += 1;
          fs.writeFileSync(
            path.join(goalDir, "plan.md"),
            `# Plan\n\nEmpty.\n\nArchitect pass ${architectPasses}.\n`,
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
      let planChecks = 0;
      harness.script(
        (req, ctx) => {
          planChecks += 1;
          if (planChecks === 2) {
            fs.writeFileSync(path.join(goalDir, "STOP"), "stop at check\n");
          }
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
      scriptKernelRoleFallbacks(harness);

      const res = await runCli(
        ["run", "--repo", repo.dir, "--goal", "stop-check"],
        harness,
        repo.dir,
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain("stop=stop-file");
      expect(planChecks).toBe(2);
      const steps = harness.calls.map((c) => fakeTurnIdentity(c).step);
      expect(steps.filter((step) => step === "plancheck")).toHaveLength(2);
      expect(steps.at(-1)).toBe("plancheck");
      const iterationTwo = harness.calls.filter((call) =>
        fakeTurnIdentity(call).record.includes("-i2-"),
      );
      expect(iterationTwo.map((call) => fakeTurnIdentity(call).step)).toEqual([
        "plancheck",
      ]);
    }
  }, 60_000);
});

describe("CLI wait-and-retry infra mode", () => {
  it("waits and retries on dispatch infra failure when launched with --on-infra wait-and-retry", async () => {
    const goalDir = makeGoal("infra-retry");
    {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(
            path.join(goalDir, "plan.md"),
            "# Plan\n\n## a\nTask a.\n",
          );
          ctx.writeOutcome(
            outcome({ summary: "planned", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "architect" },
      );
      scriptPlanAndTasks(harness, goalDir, ["a"]);
      harness.script(
        (req) =>
          fakeTurnResult(req, {
            stop: {
              kind: "infra",
              cause: "auth",
              details: "temporary token error",
            },
          }),
        {
          when: (req) =>
            fakeTurnIdentity(req).slug === "a" &&
            fakeTurnIdentity(req).step === "implement",
        },
      );
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "a.txt"), "a\n", "utf8");
          ctx.writeOutcome(
            outcome({
              summary: "a implemented",
              changeSummary: "a implemented",
            }),
          );
          return fakeTurnResult(req);
        },
        {
          when: (req) =>
            fakeTurnIdentity(req).slug === "a" &&
            fakeTurnIdentity(req).step === "implement",
        },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "qa ok", qa: { verdict: "accept" } }),
          );
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "qa" },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "approved",
              verdict: "approve",
              changeSummary: "approved a",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "review" },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "architect" },
      );
      scriptKernelRoleFallbacks(harness);

      const sleeps: number[] = [];
      const res = await runCli(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          "infra-retry",
          "--on-infra",
          "wait-and-retry",
        ],
        harness,
        repo.dir,
        async (ms) => {
          sleeps.push(ms);
        },
      );
      expect(res.code).toBe(0);
      expect(res.out).toContain("stop=done");
      expect(sleeps.length).toBeGreaterThanOrEqual(1);
    }
  }, 60_000);

  it("waits and retries on boundary infra failure and stops cleanly if STOP appears while waiting", async () => {
    const goalDir = makeGoal("infra-wait");
    {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req) =>
          fakeTurnResult(req, {
            stop: { kind: "infra", cause: "auth", details: "outage 1" },
          }),
        { when: (req) => fakeTurnIdentity(req).step === "architect" },
      );
      harness.script(
        (req) =>
          fakeTurnResult(req, {
            stop: { kind: "infra", cause: "auth", details: "outage 2" },
          }),
        { when: (req) => fakeTurnIdentity(req).step === "architect" },
      );
      scriptKernelRoleFallbacks(harness);

      const sleeps: number[] = [];
      const res = await runCli(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          "infra-wait",
          "--on-infra",
          "wait-and-retry",
        ],
        harness,
        repo.dir,
        async (ms) => {
          sleeps.push(ms);
          fs.writeFileSync(path.join(goalDir, "STOP"), "stop waiting\n");
        },
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain("stop=stop-file");
      expect(sleeps).toHaveLength(1);
    }
  }, 60_000);
});
