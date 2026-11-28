import { describe, expect, it } from "bun:test";
import os from "node:os";
import path from "node:path";
import { loadConfigs, packageRoot } from "../../src/kernel/config.js";
import { outcomeExampleVar } from "../../src/kernel/outcome-example.js";
import { packPreparerOutcomeSchemaVar } from "../../src/kernel/pack-prep.js";
import {
  taskFrontmatterVar,
  tierNamesVar,
} from "../../src/kernel/prompt-schema.js";
import { loadPromptLibrary, loadPrompts } from "../../src/kernel/prompts.js";
import { qaOutcomeSchema } from "../../src/kernel/qa.js";
import type { ProcessConfig, RunConfig } from "../../src/kernel/types.js";
import {
  TEST_ARCHITECTURE,
  TEST_BOUNDARY,
  TEST_CLASS_TYPES,
  TEST_TASK_TYPES_VAR,
} from "./helpers.js";

const OUTCOME_SCHEMA = outcomeExampleVar("implementer", "any");

const BASE_SCHEMA = outcomeExampleVar("front", "any");

const ARCHITECT_SCHEMA = outcomeExampleVar("architect", "architect");

const SUBARCHITECT_SCHEMA = outcomeExampleVar("subarchitect", "architect");

const PM_SCHEMA = outcomeExampleVar("pm", "any");

const QA_SCHEMA = outcomeExampleVar("qa", "qa", qaOutcomeSchema);

const REVIEWER_SCHEMA = outcomeExampleVar("reviewer", "review");

const CHECKER_SCHEMA = outcomeExampleVar("plan-checker", "any");

const PLAN_REVIEW_SCHEMA = outcomeExampleVar("review-architect", "any");

const PLAN_RETURN_SCHEMA = outcomeExampleVar("architect-review-return", "any");

const TASK_FRONTMATTER = taskFrontmatterVar();

const TIERS = tierNamesVar({ implementer: {}, escalation: {} });

const ROLES: Record<string, Record<string, string>> = {
  architect: {
    turn: "boundary",
    iteration: "3",
    intent_path: "/goal/intent.md",
    plan_path: "/goal/plan.md",
    checkout: "/worktrees/demo",
    pack_path: "/goal/iterations/3/context-pack.md",
    digest_path: "/goal/iterations/3/digest.md",
    steers: "- s1 (mailbox/inbox/s1.md): keep the API stable",
    outcome_path: "/goal/records/00042-i3-architect-r1/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: ARCHITECT_SCHEMA,
    task_types: TEST_TASK_TYPES_VAR,
    tiers: TIERS,
    depth: "2",
    subarchitect_block: "",
    saga_reminder: "",
  },
  subarchitect: {
    turn: "boundary",
    iteration: "3",
    epic: "auth",
    pass: "direction",
    intent_path: "/goal/intent.md",
    plan_path: "/goal/epics/auth.md",
    parent_plan_path: "/goal/plan.md",
    checkout: "/worktrees/demo",
    pack_path: "/goal/iterations/3/epics/auth/context-pack.md",
    digest_path: "/goal/iterations/3/epics/auth/digest.md",
    outcome_path: "/goal/records/00048-i3-subarchitect-r1/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: SUBARCHITECT_SCHEMA,
    task_types: TEST_TASK_TYPES_VAR,
    tiers: TIERS,
  },
  front: {
    iteration: "3",
    intent_path: "/goal/intent.md",
    plan_path: "/goal/plan.md",
    tasks_dir: "/goal/tasks",
    class_path: "/goal/class.yaml",
    pack_path: "/goal/iterations/3/context-pack.md",
    code_map_path: "/goal/code-map.md",
    checkout: "/worktrees/demo",
    setup_command: "bun install",
    gate_commands: "- test: bun test",
    outcome_path: "/goal/records/00041-i3-front-r1/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: BASE_SCHEMA,
    task_frontmatter: TASK_FRONTMATTER,
    task_types: TEST_TASK_TYPES_VAR,
    tiers: TIERS,
    class_types: TEST_CLASS_TYPES,
  },
  pm: {
    iteration: "3",
    epic: "",
    epic_scoped: "false",
    intent_path: "/goal/intent.md",
    plans: "- goal: /goal/plan.md\n  - epic `auth`: /goal/epics/auth.md",
    plan_diff: "none",
    tasks_dir: "/goal/tasks",
    existing_tasks: "- alpha | merged | abcdef1234 | deps: none | frozen",
    repair: '- task "beta" depends on missing task "ghost"',
    steers: "- s1 (mailbox/inbox/s1.md):\n  keep the API stable",
    concerns: "none",
    holds_dir: "/goal/mailbox/holds",
    stalls:
      "- alpha\n  cause: blocked: stuck\n  records: /goal/records/00007-i3-alpha-implement-r1\n  branch: factory-task/demo/alpha\n  turns: 1 spent\n  done-when: Done when: it works.",
    outcome_path: "/goal/records/00043-i3-pm-r1/outcome.yaml",
    plan_checks:
      "- alpha (replace): mechanical park\n  cause: infra: runner lost\n  records: /goal/records/00007-i3-alpha-implement-r1\n  branch: factory-task/demo/alpha\n  turns: 1 spent\n  done-when: Done when: it works.",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: PM_SCHEMA,
    task_frontmatter: TASK_FRONTMATTER,
    task_types: TEST_TASK_TYPES_VAR,
    tiers: TIERS,
  },
  implementer: {
    task_path: "/goal/tasks/alpha.md",
    cleanliness_revision: "false",
    front_pack: "/goal/iterations/3/context-pack.md",
    upscope_ask: "",
    worktree: "/worktrees/demo-tasks/alpha",
    worktrees: "",
    resume_note: "",
    report_path: ".factory/spikes/alpha.md",
    env_notes: "",
    setup_command: "bun install",
    gate_commands: "- test: bun test\n- typecheck: bun run typecheck",
    base_gates: "base abc1234def: green",
    findings: "- src/x.ts:41 needs a null check",
    outcome_path: "/worktrees/demo-tasks/alpha/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: OUTCOME_SCHEMA,
  },
  qa: {
    task_path: "/goal/tasks/alpha.md",
    worktree: "/worktrees/demo-tasks/alpha",
    worktrees: "",
    base_hash: "abc1234",
    head_hash: "def5678",
    round: "1",
    max_rounds: "3",
    last_call: "false",
    base_gates: "base abc1234def: green",
    checks_result: "pass",
    checks_tree: "3ba247e47772a8ba5874d089990419f572432df8",
    checks_log: "/goal/records/1/alpha/checks",
    gate_commands: "- test: bun test",
    prior_findings: "",
    fix_dispositions: "",
    outcome_path: "/worktrees/demo-tasks/alpha/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    upscope_ask: "",
    outcome_schema: QA_SCHEMA,
  },
  reviewer: {
    task_path: "/goal/tasks/alpha.md",
    worktree: "/worktrees/demo-tasks/alpha",
    worktrees: "",
    author: "implementer",
    base_hash: "abc1234",
    head_hash: "def5678",
    round: "1",
    max_rounds: "3",
    last_call: "false",
    base_gates: "base abc1234def: green",
    checks_result: "pass",
    checks_tree: "3ba247e47772a8ba5874d089990419f572432df8",
    checks_log: "/goal/records/1/alpha/checks",
    prior_findings: "",
    prior_concerns: "",
    upscope_ask: "",
    fix_dispositions: "",
    outcome_path: "/worktrees/demo-tasks/alpha/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: REVIEWER_SCHEMA,
  },
  digest: {
    launch_id: "previous-launch-before-3",
    goal_dir: "/goal",
    records_dir: "/goal/records",
    transcripts_dir: "/sessions/demo/launch-2",
    digest_path: "/goal/iterations/3/digest.md",
    outcome_path: "/goal/records/00044-i3-digest-r1/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: BASE_SCHEMA,
  },
  steward: {
    worktree: "/worktrees/demo-tasks/alpha",
    worktrees: "",
    branch: "factory-task/demo/alpha",
    integration_head: "abc1234def5678",
    conflicts: "conflict.txt",
    gate_commands: "- test: bun test",
    gate_log_path: "none",
    base_gates: "base abc1234def: green",
    outcome_path: "/worktrees/demo-tasks/alpha/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: BASE_SCHEMA,
  },
  intent: {
    iteration: "3",
    intent_path: "/goal/intent.md",
    steer: "- s1 (mailbox/inbox/s1.md):\n  keep the API stable",
    annotate: "false",
    triage_note: "",
    outcome_path: "/goal/records/00009-i3-s1-intent-r1/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: BASE_SCHEMA,
  },
  "plan-checker": {
    iteration: "3",
    intent_path: "/goal/intent.md",
    plans: "- goal: /goal/plan.md\n  - epic `auth`: /goal/epics/auth.md",
    checkout: "/worktrees/demo",
    tasks_dir: "/goal/tasks",
    existing_tasks: "- alpha | merged | abcdef1234 | deps: none | frozen",
    open_concerns:
      "- c-1a2b3c4d5e [risk/architect]: the retry window drops head names — alpha implement r1",
    gate_record_path: "/goal/records/00007-i3-alpha-checks-r1/end.yaml",
    outcome_path: "/goal/records/00045-i3-plan-check-r1/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: CHECKER_SCHEMA,
    task_types: TEST_TASK_TYPES_VAR,
  },
  "pack-preparer": {
    iteration: "3",
    context_data_path: "/goal/iterations/3/context-data.json",
    intent_path: "/goal/intent.md",
    plan_path: "/goal/plan.md",
    checkout: "/worktrees/demo",
    outcome_path: "/goal/records/00046-i3-packprep-r1/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: packPreparerOutcomeSchemaVar(),
  },
  scout: {
    iteration: "3",
    intent_path: "/goal/intent.md",
    checkout: "/worktrees/demo",
    code_map_path: "/goal/code-map.md",
    outcome_path: "/goal/records/00049-i3-scout-r1/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: BASE_SCHEMA,
  },
  "review-architect": {
    iteration: "3",
    intent_path: "/goal/intent.md",
    plan_path: "/goal/plan.md",
    pack_path: "/goal/iterations/3/context-pack.md",
    worktree: "/worktrees/demo",
    outcome_path: "/goal/records/00046-i3-planreview-r1/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: PLAN_REVIEW_SCHEMA,
    task_types: TEST_TASK_TYPES_VAR,
    tiers: TIERS,
  },
  "architect-review-return": {
    iteration: "3",
    intent_path: "/goal/intent.md",
    plan_path: "/goal/plan.md",
    pack_path: "/goal/iterations/3/context-pack.md",
    reviewers: "`plan-reviewer`",
    technical_findings:
      "1. plan.md:12 — the bullet assumes a module the repo lacks",
    plan_notes: "2. plan.md:40 — the done-when names no command",
    finding_count: "2",
    outcome_path: "/goal/records/00047-i3-planreturn-r1/outcome.yaml",
    validate_cmd: "bun /factory/bin/factory.ts validate",
    outcome_schema: PLAN_RETURN_SCHEMA,
  },
};

function library() {
  return loadPromptLibrary({ builtinDir: path.join(packageRoot, "prompts") });
}

function processConfig(): ProcessConfig {
  return {
    taskTypes: {},
    flows: {},
    boundary: TEST_BOUNDARY,
    architecture: TEST_ARCHITECTURE,
    reminders: 1,
  };
}

describe("role prompts", () => {
  for (const [role, vars] of Object.entries(ROLES)) {
    it(`renders ${role} from exactly its documented variables`, () => {
      const lib = library();
      const placeholders = new Set(lib.placeholders(role, vars));
      expect([...placeholders].sort()).toEqual(Object.keys(vars).sort());

      const rendered = lib.render(role, vars);
      expect(rendered).toMatchSnapshot(role);
      expect(rendered).not.toContain("{{");

      for (const name of placeholders) {
        const missing = { ...vars };
        delete missing[name];
        expect(() => lib.render(role, missing)).toThrow(
          "Missing required prompt variables",
        );
      }
    });
  }

  it("defaults the checks handoff when a render has no checks record", () => {
    const lib = loadPrompts(processConfig(), os.tmpdir(), {
      run: {} as RunConfig,
    });
    const vars = { ...ROLES.reviewer! };
    for (const name of ["checks_result", "checks_tree", "checks_log"])
      delete vars[name];
    const rendered = lib.render("reviewer", vars);
    expect(rendered).toContain("- checks: `no checks run`");
    expect(rendered).toContain("- checks tree: `unknown`");
    expect(rendered).toContain("- checks log: `unknown`");
  });

  it("renders a review with no base record as `not recorded`, never as green", () => {
    const lib = loadPrompts(processConfig(), os.tmpdir(), {
      run: {} as RunConfig,
    });
    const vars = { ...ROLES.reviewer! };
    delete vars.base_gates;
    const rendered = lib.render("reviewer", vars);
    expect(rendered).toContain("- base gates: not recorded —");
    expect(rendered).toContain(
      "when it is `not recorded`, every such claim is a finding",
    );
    expect(rendered).not.toContain("base abc1234def");
  });

  it("keeps role text out of a separate system channel", () => {
    // The harness contract has `system`, but a harness has no system flag; role
    // identity must therefore live in the rendered prompt itself (KERNEL0 S3).
    const rendered = library().render("architect", ROLES.architect!);
    expect(rendered.startsWith("You are the architect")).toBe(true);
  });

  it("asks every level for what is achieved and what is of concern", () => {
    const lib = library();
    for (const [role, vars] of Object.entries(ROLES)) {
      const rendered = lib.render(role, vars);
      expect(rendered, role).toContain("What is achieved goes in");
      expect(rendered, role).toContain("What is of concern goes in");
      expect(rendered, role).toContain("Calibrate by who acts");
      expect(rendered, role).toContain(
        "A concern set that is mostly `fyi` is a log the next stage stops reading",
      );
      // The filled example a level copies models a concern someone acts on.
      expect(rendered, role).toContain("calibration: architect");
    }
  });
});

describe("task scope fragment", () => {
  it("renders the same class definitions into every agent that may upscope", () => {
    const lib = library();
    const fragment = lib.render("task-scope", {}).trim();
    expect(fragment.length).toBeGreaterThan(0);
    for (const role of [
      "front",
      "architect",
      "subarchitect",
      "pm",
      "implementer",
      "qa",
      "reviewer",
      "review-architect",
    ] as const) {
      const rendered = lib.render(role, ROLES[role]!);
      expect(rendered.split(fragment).length - 1, role).toBe(1);
    }
  });
});

describe("preset snapshots", () => {
  const shippedPresets = loadConfigs(packageRoot).process.presets;
  for (const preset of ["autonomous", "principal", "detailed"]) {
    for (const role of ["architect", "subarchitect", "pm"]) {
      it(`renders ${role} with ${preset} preset`, () => {
        const process: ProcessConfig = {
          taskTypes: {},
          flows: {},
          boundary: TEST_BOUNDARY,
          architecture: TEST_ARCHITECTURE,
          reminders: 1,
          presets: shippedPresets,
        };
        const run: RunConfig = {
          preset,
        } as RunConfig;
        const lib = loadPrompts(process, os.tmpdir(), { run });
        const rendered = lib.render(role, ROLES[role]!);
        expect(rendered).toContain("What is achieved goes in");
        expect(rendered).toContain("Record one only for a real limitation");
        expect(rendered).toContain(`Human involvement (\`${preset}\`):`);
        expect(rendered).toMatchSnapshot(`${role}-${preset}`);
      });
    }
  }
});

/**
 * Each role's rendered size ceiling in UTF-8 bytes — the kernel's
 * `promptBytes` and the checked debloat rule. A grown prompt fails here;
 * lower a ceiling when its prompt shrinks.
 */
const ROLE_BYTE_BUDGETS: Record<string, number> = {
  architect: 14179,
  subarchitect: 12249,
  front: 7755,
  pm: 17709,
  implementer: 8505,
  qa: 9750,
  reviewer: 10763,
  digest: 5581,
  steward: 5452,
  intent: 4911,
  "plan-checker": 9459,
  "pack-preparer": 5970,
  scout: 4709,
  "review-architect": 13809,
  "architect-review-return": 5888,
};

describe("prompt debloat budgets", () => {
  it("keeps every role prompt within its budget", () => {
    expect(Object.keys(ROLE_BYTE_BUDGETS).sort()).toEqual(
      Object.keys(ROLES).sort(),
    );
    const lib = library();
    const over = Object.entries(ROLES)
      .map(([role, vars]) => ({
        role,
        bytes: Buffer.byteLength(lib.render(role, vars), "utf8"),
      }))
      .filter(({ role, bytes }) => bytes > (ROLE_BYTE_BUDGETS[role] ?? 0))
      .map(
        ({ role, bytes }) =>
          `${role}: ${bytes} > ${ROLE_BYTE_BUDGETS[role] ?? 0} bytes`,
      );
    expect(over).toEqual([]);
  });
});
