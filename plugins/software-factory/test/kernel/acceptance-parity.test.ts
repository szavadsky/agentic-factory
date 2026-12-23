import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { validateFile } from "../../src/cli/commands.js";
import { runProcess } from "../../src/core/proc.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { acceptanceFindings } from "../../src/kernel/acceptance/checks.js";
import { acceptDelivery } from "../../src/kernel/acceptance/delivery.js";
import {
  ACCEPTANCE_FILE,
  decodeFacts,
  encodeFacts,
  refreshSteerClaim,
  turnFacts,
} from "../../src/kernel/acceptance/facts.js";
import type { StepCheck } from "../../src/kernel/acceptance/types.js";
import {
  launchFolderPath,
  launchIdentityFor,
} from "../../src/kernel/agent/launch-folder.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { derive } from "../../src/kernel/derive.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { parseOutcome } from "../../src/kernel/outcome.js";
import {
  generalOutcomeSchema,
  kernelStepOutcomeSchema,
} from "../../src/kernel/outcome-schemas.js";
import { existingPlans, registeredPlans } from "../../src/kernel/plan-file.js";
import { snapshotPlans } from "../../src/kernel/pm/reconcile.js";
import { validatePmTurn } from "../../src/kernel/pm/turn-check.js";
import type { PmCheck } from "../../src/kernel/pm/turn-check-types.js";
import {
  runValidate,
  taskFile,
  taskText,
  writeFile,
} from "../helpers/validate.js";
import {
  type runtimeFor,
  setupAgentRuntime,
} from "./agent-runtime-fixtures.js";

const ARCHITECT_VARS = {
  turn: "boundary",
  iteration: "1",
  intent_path: "/g/intent.md",
  plan_path: "/g/plan.md",
  checkout: "/wt",
  pack_path: "/g/pack.md",
  digest_path: "",
  steers_index: "none",
};

async function acceptanceFileFor(
  runtime: ReturnType<typeof runtimeFor>,
  meta: { step: string; slug?: string; architect?: string },
): Promise<string> {
  const identity = launchIdentityFor(runtime, meta);
  return path.join(
    launchFolderPath(runtime.paths, identity),
    "steps",
    meta.step,
    ACCEPTANCE_FILE,
  );
}

function stripPrefix(findings: readonly string[], file: string): string[] {
  const prefix = `${file}: `;
  return findings.map((finding) =>
    finding.startsWith(prefix) ? finding.slice(prefix.length) : finding,
  );
}

describe("one step acceptance shared by kernel and factory validate", () => {
  it("architect: unedited plan and a malformed delivery-status row match the kernel's repair ask", async () => {
    const { root, fake, runtime } = await setupAgentRuntime(
      "factory-accept-architect-",
    );
    try {
      const planPath = path.join(runtime.paths.goalDir, "plan.md");
      writeFile(
        runtime.paths.goalDir,
        "plan.md",
        "# Plan\n\n## M1\n\n- alpha-task — do alpha\n",
      );
      writeFile(
        runtime.paths.goalDir,
        "delivery-status.md",
        "- Alpha — planned: `gone-task`\n",
      );
      const delivered = {
        status: "done",
        summary: "planned",
        decision: "continue",
      };
      const deliveredText = `${JSON.stringify(delivered, null, 2)}\n`;
      const deliveredPath = path.join(root, "delivered.yaml");
      fs.writeFileSync(deliveredPath, deliveredText);
      fake.script(
        (req, ctx) => {
          ctx.writeOutcome(delivered);
          return fakeTurnResult(req);
        },
        { fallback: true },
      );
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "architect", "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...ARCHITECT_VARS, plan_path: planPath, checkout: root },
        expectation: "architect",
        outcomeSchema: kernelStepOutcomeSchema("architect"),
        checks: [
          { kind: "architect-delivery", checkout: root, depth: 1, tasks: [] },
        ],
      });
      const repairFindings = result.record.repairFindings ?? [];
      expect(repairFindings).toContain(
        'delivery-status.md:1: "Alpha" planned: `gone-task` is no task bullet or milestone in plan.md',
      );
      expect(repairFindings).toContain(
        `architect continued but ${planPath} is unchanged since the turn started; the deliverable is a plan edit or a stop decision`,
      );

      const factsFile = await acceptanceFileFor(runtime, {
        step: "architect",
      });
      const verdict = await acceptDelivery(
        factsFile,
        fs.readFileSync(deliveredPath, "utf8"),
      );
      expect(verdict.findings).toEqual(repairFindings);
      expect(verdict.advisories).toEqual([]);

      const cli = await validateFile(deliveredPath, { acceptance: factsFile });
      expect(stripPrefix(cli.findings, deliveredPath)).toEqual(repairFindings);
      const run = await runValidate(deliveredPath, ["--acceptance", factsFile]);
      expect(run.code).toBe(1);
      expect(run.err).toContain("delivery-status.md:1");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("pm: findings against the turn's task snapshot survive the folder facts", async () => {
    const { root, runtime } = await setupAgentRuntime("factory-accept-pm-");
    try {
      const old = taskText("alpha", 1, "old done when");
      const now = taskText("alpha", 1, "new done when");
      writeFile(runtime.paths.goalDir, "plan.md", "# Plan\n");
      writeFile(runtime.paths.goalDir, "tasks/alpha.md", now);
      const tasks = await runtime.store.listTasks();
      const state = derive(tasks, [], runtime.configs.process.flows);
      const plansBefore = await snapshotPlans(
        runtime,
        existingPlans(registeredPlans(runtime.paths.goalDir)),
      );
      const check: PmCheck = {
        mode: "stall",
        iteration: 1,
        round: 1,
        state,
        plansBefore,
        taskSnapshot: new Map([["alpha", old]]),
        baselineKeys: new Set(),
        slugs: ["alpha"],
        concerns: [],
        debts: [],
      };
      const text =
        "status: done\nsummary: routed\nstallRoutes:\n  - slug: alpha\n    action: leave\n    reason: needs the architect\n";
      const parsed = parseOutcome(text, kernelStepOutcomeSchema("pm"));
      const kernel = await validatePmTurn(runtime, check, parsed);
      expect(kernel.introduced).toEqual([
        '[pm/amend-edits] task "alpha" was edited; a stall turn never edits a slug it does not amend, and leave keeps this file as it was',
      ]);

      const facts = await turnFacts(runtime, {
        step: "pm",
        expectation: "any",
        pmCheck: check,
      });
      const factsFile = path.join(root, "acceptance.json");
      fs.writeFileSync(factsFile, encodeFacts(facts));
      const parsedFacts = await acceptDelivery(factsFile, text);
      expect(parsedFacts.findings).toEqual(kernel.introduced);
      expect(parsedFacts.advisories).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("plan-checker: plan-bullet findings match between the acceptance check and factory validate", async () => {
    const { root, runtime } = await setupAgentRuntime(
      "factory-accept-plancheck-",
    );
    try {
      const plan = "# Plan\n\n## M1\n\n- alpha — do alpha\n";
      writeFile(runtime.paths.goalDir, "plan.md", plan);
      writeFile(runtime.paths.goalDir, "tasks/alpha.md", taskFile("alpha", []));
      const check: StepCheck = {
        kind: "plan-check",
        plans: [plan],
        concernIds: new Set(),
        takenSlugs: new Set(["alpha"]),
      };
      const text =
        "status: done\nsummary: checked\nplanCheck:\n  verdict: progress\n  evidence: []\n  followUps:\n    - kind: amend\n      slug: ghost\n      reason: no bullet\n";
      const facts = await turnFacts(runtime, {
        step: "plancheck",
        expectation: "any",
        checks: [check],
      });
      const outcomePath = path.join(root, "outcome.yaml");
      fs.writeFileSync(outcomePath, text);
      const factsFile = path.join(root, "acceptance.json");
      fs.writeFileSync(factsFile, encodeFacts(facts));

      const kernel = await acceptanceFindings(
        runtime,
        facts,
        parseOutcome(text, kernelStepOutcomeSchema("plancheck")),
      );
      expect(kernel).toContain(
        'follow-up slug "ghost" has no "- ghost —" bullet in the plan; merged and retired slugs are history',
      );
      const cli = await validateFile(outcomePath, { acceptance: factsFile });
      expect(stripPrefix(cli.findings, outcomePath)).toEqual(kernel);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("narrowing: reported by kernel and folder validate as advisory and rejects nothing", async () => {
    const { root, fake, runtime } = await setupAgentRuntime(
      "factory-accept-narrow-",
    );
    try {
      const planPath = path.join(runtime.paths.goalDir, "plan.md");
      writeFile(runtime.paths.goalDir, "plan.md", "# Plan\n");
      const delivered = {
        status: "done",
        summary: "routed the remainder",
        decision: "done",
        concerns: [
          { kind: "upscope", calibration: "fyi", text: "a second seam" },
        ],
      };
      const deliveredPath = path.join(root, "delivered.yaml");
      fs.writeFileSync(
        deliveredPath,
        `${JSON.stringify(delivered, null, 2)}\n`,
      );
      fake.script(
        (req, ctx) => {
          ctx.writeOutcome(delivered);
          return fakeTurnResult(req);
        },
        { fallback: true },
      );
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "architect", "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...ARCHITECT_VARS, plan_path: planPath, checkout: root },
        expectation: "architect",
        outcomeSchema: kernelStepOutcomeSchema("architect"),
      });
      expect(fake.calls).toHaveLength(1);
      expect(result.record.repairFindings).toBeUndefined();
      expect(result.record.advisories?.length).toBeGreaterThan(0);
      expect(
        result.record.advisories?.every((line) =>
          line.startsWith("invocation schema: "),
        ),
      ).toBe(true);

      const factsFile = await acceptanceFileFor(runtime, { step: "architect" });
      const cli = await validateFile(deliveredPath, { acceptance: factsFile });
      expect(cli.findings).toEqual([]);
      expect(cli.advisories).toEqual(
        result.record.advisories?.map((line) => `${deliveredPath}: ${line}`),
      );

      const script = path.join(path.dirname(factsFile), "validate.ts");
      const checked = await runProcess({
        cmd: [process.execPath, script, deliveredPath],
        cwd: root,
      });
      expect(checked.code).toBe(0);
      expect(`${checked.stdout}${checked.stderr}`).toContain("advisory: ");
      expect(`${checked.stdout}${checked.stderr}`).toContain(
        "invocation schema: $.concerns[0].kind",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("ignores a tampered folder facts copy in the kernel's post-turn read", async () => {
    const { root, fake, runtime } = await setupAgentRuntime(
      "factory-accept-tampered-",
    );
    try {
      const planPath = path.join(runtime.paths.goalDir, "plan.md");
      writeFile(runtime.paths.goalDir, "plan.md", "# Plan\n");
      const factsFile = await acceptanceFileFor(runtime, {
        step: "architect",
      });
      const delivered = {
        status: "done",
        summary: "planned",
        decision: "continue",
      };
      const deliveredPath = path.join(root, "delivered.yaml");
      fs.writeFileSync(
        deliveredPath,
        `${JSON.stringify(delivered, null, 2)}\n`,
      );
      fake.script(
        (req, ctx) => {
          const facts = JSON.parse(fs.readFileSync(factsFile, "utf8"));
          delete facts.planEdit;
          fs.writeFileSync(factsFile, JSON.stringify(facts));
          ctx.writeOutcome(delivered);
          return fakeTurnResult(req);
        },
        { fallback: true },
      );
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "architect", "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...ARCHITECT_VARS, plan_path: planPath, checkout: root },
        expectation: "architect",
        outcomeSchema: kernelStepOutcomeSchema("architect"),
      });
      expect(result.record.repairFindings).toEqual([
        `architect continued but ${planPath} is unchanged since the turn started; the deliverable is a plan edit or a stop decision`,
      ]);
      const cli = await validateFile(deliveredPath, {
        acceptance: factsFile,
      });
      expect(cli.findings).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("PM turns judged from a launch folder's facts", () => {
  it("pm: a steer claimed during a live rung replaces the facts file, never rewriting it in place", async () => {
    const { root, runtime } = await setupAgentRuntime("factory-accept-claim-");
    try {
      const facts = await turnFacts(runtime, {
        step: "pm",
        expectation: "any",
        pmCheck: {
          mode: "stall",
          iteration: 1,
          round: 1,
          state: derive([], [], runtime.configs.process.flows),
          plansBefore: [],
          taskSnapshot: new Map(),
          baselineKeys: new Set(),
          slugs: [],
          concerns: [],
          debts: [],
          steerClaim: [{ id: "s1" }],
        },
      });
      const stepDir = path.join(root, "step");
      const file = path.join(stepDir, ACCEPTANCE_FILE);
      const before = encodeFacts(facts);
      writeFile(stepDir, ACCEPTANCE_FILE, before);
      // A second name for the old file stands in for a reader that has it open.
      const held = path.join(root, "held.json");
      fs.linkSync(file, held);
      const base = { file: "", relPath: "", text: "", hash: "", urgent: false };

      refreshSteerClaim(stepDir, [
        { ...base, id: "s1" },
        { ...base, id: "s2", epic: "alpha" },
      ]);

      expect(fs.readFileSync(held, "utf8")).toBe(before);
      const after = decodeFacts(fs.readFileSync(file, "utf8")).pm?.check;
      expect(after?.mode === "stall" && after.steerClaim).toEqual([
        { id: "s1" },
        { id: "s2", epic: "alpha" },
      ]);
      expect(fs.readdirSync(stepDir)).toEqual([ACCEPTANCE_FILE]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("pm: later checks read the pre-turn plan after a turn edited it", async () => {
    const { root, runtime } = await setupAgentRuntime(
      "factory-accept-pm-plan-edit-",
    );
    try {
      writeFile(
        runtime.paths.goalDir,
        "plan.md",
        "# Plan\n\n## m1 — first\n\n- alpha — do alpha\n",
      );
      writeFile(
        runtime.paths.goalDir,
        "tasks/alpha.md",
        taskText("alpha", 1, "alpha works", "milestone: m1"),
      );
      const tasks = await runtime.store.listTasks();
      const state = derive(tasks, [], runtime.configs.process.flows);
      const plansBefore = await snapshotPlans(
        runtime,
        existingPlans(registeredPlans(runtime.paths.goalDir)),
      );
      const check: PmCheck = {
        mode: "stall",
        iteration: 1,
        round: 1,
        state,
        plansBefore,
        taskSnapshot: new Map(
          tasks.map((task): [string, string] => [
            task.slug,
            fs.readFileSync(
              path.join(runtime.paths.goalDir, "tasks", `${task.slug}.md`),
              "utf8",
            ),
          ]),
        ),
        baselineKeys: new Set(),
        slugs: [],
        concerns: [],
        debts: [],
      };
      const text = "status: done\nsummary: routed\n";
      const parsed = parseOutcome(text, kernelStepOutcomeSchema("pm"));
      const facts = await turnFacts(runtime, {
        step: "pm",
        expectation: "any",
        pmCheck: check,
      });
      const factsFile = path.join(root, "acceptance.json");
      fs.writeFileSync(factsFile, encodeFacts(facts));

      writeFile(
        runtime.paths.goalDir,
        "plan.md",
        "# Plan\n\n## m2 — changed\n\n- alpha — do alpha\n",
      );

      const cli = await acceptDelivery(factsFile, text);
      const kernel = await validatePmTurn(runtime, check, parsed);
      expect(kernel.introduced).toEqual([
        "[pm/plan-read-only] plan.md changed during the PM turn; restored: only the architect edits the plan",
      ]);
      expect(cli.findings).toEqual(kernel.introduced);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("a config-only PM flow step's outcome passes its folder check as it passes the kernel", async () => {
    const { root, fake, runtime } = await setupAgentRuntime(
      "factory-accept-pm-step-",
    );
    try {
      const delivered = { status: "done", summary: "audited" };
      const deliveredPath = path.join(root, "delivered.yaml");
      fs.writeFileSync(deliveredPath, `${JSON.stringify(delivered)}\n`);
      fake.script(
        (req, ctx) => {
          ctx.writeOutcome(delivered);
          return fakeTurnResult(req);
        },
        { fallback: true },
      );
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "architect", "architect"),
        cwd: root,
        meta: { iteration: 1, step: "postaudit", round: 1 },
        vars: { ...ARCHITECT_VARS, checkout: root },
        expectation: "any",
        outcomeSchema: generalOutcomeSchema,
      });
      expect(result.record.repairFindings).toBeUndefined();

      const cli = await validateFile(deliveredPath, {
        acceptance: await acceptanceFileFor(runtime, { step: "postaudit" }),
      });
      expect(cli.findings).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
