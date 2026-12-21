/** launch-scope prompt variables. Aggregated, in scope order, by `../prompt-var-registry.ts`. */

import type { PromptVarDef } from "../prompt-var-types.js";

export const LAUNCH_PROMPT_VARS: readonly PromptVarDef[] = [
  // launch
  {
    name: "author",
    level: "launch",
    meaning:
      "The role whose body a reviewer prompt includes, `implementer` unless the turn names another.",
    sample: "implementer",
  },
  {
    name: "class_types",
    level: "launch",
    meaning:
      "The configured task types a front-classified goal may be written as, rendered from the process config.",
    sample:
      "`trivial` for trivial, `development` or `analysis` or `computer-use` or `noqa` for task",
  },
  {
    name: "depth",
    level: "launch",
    meaning:
      "The configured hierarchy depth (`1` by default); `2` renders the architect register.",
    sample: "2",
  },
  {
    name: "gate_commands",
    level: "launch",
    meaning:
      "Configured gate commands as `- id: command` lines, `none` when the repo config declares none.",
    sample:
      "- typecheck: plugins/software-factory/scripts/gates.sh plugins/software-factory typecheck\n- tests: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite fast\n- format: plugins/software-factory/scripts/gates.sh plugins/software-factory format\n- lint: plugins/software-factory/scripts/gates.sh plugins/software-factory lint\n- schema-validation: plugins/software-factory/scripts/gates.sh plugins/software-factory schema-validation\n- agent-flow: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite agent-flow\n- merge-landing: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite merge-landing\n- state-steering: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite state-steering\n- plan-scenarios: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite plan-scenarios\n- kernel-contracts: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite kernel-contracts\n- runtime-harness: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite runtime-harness\n- cli-tooling: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite cli-tooling",
  },
  {
    name: "gate_tiers",
    level: "launch",
    meaning:
      "The gate tiers a discovered gate may name, from the gate schema, as `a | b`.",
    sample: "dry-run gate_tiers",
  },
  {
    name: "milestone_fields",
    level: "launch",
    meaning:
      "The line keys a plan milestone section carries, from the kernel task schema.",
    sample:
      "`done:`, `direction:`, `known issues:`, `options:`, `limits:`, `after:`",
  },
  {
    name: "multirepo_note",
    level: "launch",
    meaning:
      "The multirepo cwd note naming the selected backend and its short doc, empty on a one-repo project.",
    sample: "",
  },
  {
    name: "outcome_schema",
    level: "launch",
    meaning:
      "Outcome YAML example rendered from the kernel outcome schema, narrowed to the fields this step delivers.",
    sample:
      "A complete outcome for this step:\n\n```yaml\nstatus: done\nsummary: |-\n  the requested work is complete and the gates pass\nconcerns:\n  - kind: debt\n    calibration: architect\n    text: |-\n      the retry path has no test without a live harness\n    evidence: |-\n      test/prompts.test.ts\ndebtClosed: []\nsteerAnswers:\n  - steer: s1\n    answer: |-\n      the API stays stable\nreplies:\n  - finding: 1\n    reply: |-\n      fixed in the code; the test covers it\n```",
  },
  {
    name: "project_type",
    level: "launch",
    meaning:
      "The process config's configured project type, empty when unset (rendering the domain-neutral architect body).",
    sample: "software",
  },
  {
    name: "saga_reminder",
    level: "launch",
    meaning:
      "Rendered consider-a-saga block naming the goal's task count and the configured `sagaTaskCount`, empty at or below the threshold or when none is configured.",
    sample:
      "## Consider a saga or TBD slugs\n\nThis goal holds 24 tasks, past the 20 threshold. Weigh two options against the pack's `Scope:` line in the code-map section, shown even when collapsed. A saga: layered work runs as one epic per layer, each with its own plan and depth-2 subarchitect, registered in `plan.md`. The alternative: one plan for the slugs you can plan now, the rest listed as TBD slugs in `delivery-status.md` until a later iteration. The choice is yours; a goal that does neither stays one plan.\n\n",
  },
  {
    name: "setup_command",
    level: "launch",
    meaning: "Repository worktree setup command, `none` when not needed.",
    sample:
      "bun install --cwd plugins/software-factory --frozen-lockfile --silent",
  },
  {
    name: "slow_gates",
    level: "launch",
    meaning:
      "Slow gates as `- id — describe` lines while the launch's slow/fast mode is not `off`, empty otherwise.",
    sample: "",
  },
  {
    name: "slow_prompt",
    level: "launch",
    meaning: "The run config's `slowFastGate.slow.prompt` text.",
    sample: "dry-run slow_prompt",
  },
  {
    name: "subagents",
    level: "launch",
    meaning:
      "The architect alias harness's `Caps.subagents` value (`none` by default; `steer` renders the steering tool instructions).",
    sample: "none",
  },
  {
    name: "task_frontmatter",
    level: "launch",
    meaning: "Frontmatter YAML skeleton rendered from the kernel task schema.",
    sample:
      "```yaml\nslug: namespaced kebab-case, matches the file name\ntitle: one line\ntype: one of the configured task types; it supplies flow, kind and schema\ndeps: [a task slug or milestone slug that must land first]\nrelatedIntentSlugs: []  # the goal intent's [[Slug]]s this task serves, without brackets, copied from the plan bullet's reqs; empty for foundational or exploratory work\nepic: the epic that owns this task; absent means goal-level work  # optional\ntier: default, or a run-config alias  # optional\nrevision: one more than the parked revision when amending  # optional\nbase: the parked slug this continues  # optional\nmilestone: plan milestone slug  # optional\nconcerns: []  # optional; concern keys or debt ids this task owns; an owned item leaves the architect pack while the task is open\nsource: plan heading, front, steer, stall or plan-check turn\ndesign: []  # plan headings carried verbatim, optional `#Lstart-Lend`\nenvNotes: [one environment fact, flake or workaround]  # optional; infra facts, known flakes and workarounds for this task's implementer turns\nrepairTurns: outcome-repair turns for this task's turns  # optional\nturnMinutes: per-turn wall bound in minutes  # optional\nadvisory: this task's checks are advisory: recorded and shown, never blocking  # optional\nfixes: [one concern id]  # optional; tester concern ids this task fixes; their hold skips it\n```",
  },
  {
    name: "task_types",
    level: "launch",
    meaning:
      "Configured task types, one block per group in config order with each type's flow, kind, output schema and flags.",
    sample:
      "delivery — issue when: the work changes the repo and lands through QA and review\n- development (flow: implement-review, kind: development, schema: outcome, use when: change meant to land in the repo and merge after QA and review)\n- computer-use (flow: computer-use, kind: development, schema: outcome, use when: a delivery that needs browser tests — implementer, a browser acceptance turn, then QA and review)\n- noqa (flow: noqa, kind: development, schema: outcome, use when: docs-only work with no functional changes — implementer and reviewer without QA, escalation allowed)\n- trivial (flow: just-implement, kind: development, schema: outcome, use when: small fully understood change with one implement turn and no acceptance step)\n\nknowledge — issue when: the next decision needs an answer, a finding or a report rather than a merged change\n- spike (flow: spike, kind: spike, schema: outcome, use when: question only evidence answers — finished with findings and never merged)\n- fact-finder (flow: fact-find, kind: spike, schema: outcome, nogit: true, use when: document behavior or research libraries and best practices — one researcher turn, its file may live outside git)\n- poc (flow: poc, kind: spike, schema: outcome, nogit: true, use when: explore an approach without production intent — implementer and reviewer, its product may live outside git)\n- analysis (flow: analysis, kind: development, schema: outcome, nogit: true, use when: focused tradeoff or demarcation analysis — a researcher turn then review; finishes with its report when it commits nothing, merges when it changes the tree)\n\nbarrier — issue when: later work must wait for an operator action such as a build promotion\n- promote (flow: spike, kind: spike, schema: outcome, nogit: true, promote: true, use when: an operator barrier — landing this batch needs a build promotion before the work depending on it starts; the launch drains and stops so the operator promotes, then a relaunch continues)",
  },
  {
    name: "threshold",
    level: "launch",
    meaning: "Configured `process.sagaTaskCount` limit.",
    sample: "20",
  },
  {
    name: "tiers",
    level: "launch",
    meaning:
      "Run-config alias names in config order (`default` is kernel vocabulary for no tier override).",
    sample: "none",
  },
  {
    name: "validate_cmd",
    level: "launch",
    meaning:
      "Absolute validate command for this launch (`bun <build>/bin/factory.ts validate`), carrying `--run-config <launch run config>` when the launch has one so PM decision checks use the launch's limits.",
    sample:
      "/home/slava/.bun/bin/bun /home/slava/aiexp/agentic-swarm/plugins/software-factory/bin/factory.ts validate",
  },
];
