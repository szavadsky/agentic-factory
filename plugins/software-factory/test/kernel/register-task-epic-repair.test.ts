import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { epicTask } from "./saga-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

const INTENT = "# Goal\n\n- [[KernelCore]] The kernel works.\n";

const ALPHA_ONLY_PLAN = `# Milestone 1

## Architect register

- epic \`alpha\` | architect \`subarchitect\` | plan \`epics/alpha.md\` | scope \`alpha.txt\` | opened i1 | active

## Milestone 1

- goal-only — goal-level work.
`;

const FIXED_PLAN = `${ALPHA_ONLY_PLAN.replace(
  "## Milestone 1\n\n- goal-only",
  "- epic `ghost` | architect `subarchitect` | plan `epics/ghost.md` | scope `ghost.txt` | opened i1 | active\n\n## Milestone 1\n\n- goal-only",
)}`;

const CLOSED_ALPHA_PLAN = ALPHA_ONLY_PLAN.replace(
  "| opened i1 | active",
  "| opened i1 | closed i1: done early",
);

/** The epic a consult record names, read from its started.yaml. */
function consultedEpic(req: Parameters<FakeHarness["turn"]>[0]): string {
  let dir = path.dirname(req.outcomePath!);
  while (!fs.existsSync(path.join(dir, "started.yaml"))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("no record directory for the consult");
    dir = parent;
  }
  const started = fs.readFileSync(path.join(dir, "started.yaml"), "utf8");
  const epic = /^architect: (.+)$/m.exec(started)?.[1];
  if (epic === undefined) throw new Error("the consult record names no epic");
  return epic;
}

function scriptBoundaryTail(harness: FakeHarness, goalDir: string): void {
  harness.script(
    (req, ctx) => {
      const epic = consultedEpic(req);
      const epicPlanPath = path.join(goalDir, `epics/${epic}.md`);
      fs.mkdirSync(path.dirname(epicPlanPath), { recursive: true });
      fs.writeFileSync(
        epicPlanPath,
        `# Epic ${epic}\n\n## M1\n\n- ${epic}.work — do ${epic}.\n`,
        "utf8",
      );
      if (epic === "alpha") {
        const epicStatusPath = path.join(
          goalDir,
          "epics/alpha/delivery-status.md",
        );
        fs.mkdirSync(path.dirname(epicStatusPath), { recursive: true });
        fs.writeFileSync(
          epicStatusPath,
          "- KernelCore — planned: `alpha.work`\n",
          "utf8",
        );
      }
      ctx.writeOutcome(
        outcome({ summary: `epic ${epic} planned`, decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    {
      when: (req) => fakeTurnIdentity(req).step === "subarchitect",
      fallback: true,
    },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no task edits" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
}

async function runScenario(opts: {
  taskSlug: string;
  taskEpic: string;
  plansByAttempt: readonly [string, string];
}) {
  const { repo, goal, goalDir } = setupFlowRepo({
    process: { hierarchy: { depth: 2 } },
  });
  try {
    fs.writeFileSync(path.join(goalDir, "intent.md"), INTENT, "utf8");
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    fs.mkdirSync(runtime.store.tasksDir, { recursive: true });
    fs.writeFileSync(
      path.join(runtime.store.tasksDir, `${opts.taskSlug}.md`),
      epicTask(opts.taskSlug, opts.taskEpic, `${opts.taskEpic}.txt`),
      "utf8",
    );

    let archCalls = 0;
    const archPrompts: string[] = [];
    harness.script(
      (req, ctx) => {
        const index = Math.min(archCalls, opts.plansByAttempt.length - 1);
        archCalls += 1;
        archPrompts.push(promptWithFolder(req));
        const plan = opts.plansByAttempt[index] ?? opts.plansByAttempt[1];
        fs.writeFileSync(runtime.store.plans.path, plan, "utf8");
        fs.writeFileSync(
          path.join(goalDir, "delivery-status.md"),
          "- KernelCore — in alpha: planned\n",
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "architect" }), fallback: true },
    );
    scriptBoundaryTail(harness, goalDir);

    const result = await runBoundary(runtime, { relaunch: false });
    const records = await runtime.store.listRecords();
    const archRecord = records.find((r) => r.step === "architect");
    const subCalls = records.filter((r) => r.step === "subarchitect").length;
    return { result, archCalls, subCalls, archPrompts, archRecord };
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("register task-epic repair", () => {
  it("draws one architect repair turn for an open task naming an unknown epic and proceeds once fixed", async () => {
    const run = await runScenario({
      taskSlug: "ghost.work",
      taskEpic: "ghost",
      plansByAttempt: [ALPHA_ONLY_PLAN, FIXED_PLAN],
    });
    expect(run.result.decision).toBe("continue");
    expect(run.archCalls).toBe(2);
    expect(run.archPrompts[1]).toContain(
      'task "ghost.work" names unknown epic "ghost"',
    );
    expect(run.archRecord?.repairFindings).toEqual([
      'task "ghost.work" names unknown epic "ghost"',
    ]);
    expect(run.archRecord?.repairFindingsResolved).toBe(true);
  });

  it("blocks after the single repair turn when the repair leaves the task-epic finding", async () => {
    const run = await runScenario({
      taskSlug: "ghost.work",
      taskEpic: "ghost",
      plansByAttempt: [ALPHA_ONLY_PLAN, ALPHA_ONLY_PLAN],
    });
    expect(run.result.decision).toBe("blocked");
    expect(run.archCalls).toBe(2);
    expect(run.subCalls).toBe(0);
    expect(run.archRecord?.repairFindings).toEqual([
      'task "ghost.work" names unknown epic "ghost"',
    ]);
    expect(run.archRecord?.repairFindingsResolved).toBeUndefined();
    expect(run.archRecord?.outcome?.status).toBe("failed");
  });

  it("draws one repair turn when an open task names a closed epic and proceeds once restored active", async () => {
    const run = await runScenario({
      taskSlug: "alpha.work",
      taskEpic: "alpha",
      plansByAttempt: [CLOSED_ALPHA_PLAN, ALPHA_ONLY_PLAN],
    });
    expect(run.result.decision).toBe("continue");
    expect(run.archCalls).toBe(2);
    expect(run.archPrompts[1]).toContain(
      'task "alpha.work" names closed epic "alpha" (closed i1)',
    );
    expect(run.archRecord?.repairFindingsResolved).toBe(true);
  });
});
