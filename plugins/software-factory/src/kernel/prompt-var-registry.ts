/**
 * The one prompt-variable contract: every variable a template can
 * reference, defined once by name, scope level, meaning and sample.
 *
 * Levels nest launch > goal > iteration > task > turn: a variable's
 * value is computed only at its level and is visible to every deeper
 * level. `meaning` describes the value itself, never one prompt's use
 * of it; that stays in the prompt text. `sample` is the value the
 * prompt dry-run renders with, so swapping a fixture for its sample
 * leaves every render byte-identical.
 */

import type { PromptVarDef } from "./prompt-var-types.js";

export type { PromptVarDef } from "./prompt-var-types.js";

/** Every prompt variable, grouped by level from widest to narrowest scope. */
export const PROMPT_VARS: readonly PromptVarDef[] = [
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
      "- typecheck: plugins/software-factory/scripts/gates.sh plugins/software-factory typecheck\n- tests: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite fast\n- format: plugins/software-factory/scripts/gates.sh plugins/software-factory format\n- lint: plugins/software-factory/scripts/gates.sh plugins/software-factory lint\n- schema-validation: plugins/software-factory/scripts/gates.sh plugins/software-factory schema-validation\n- agent-flow: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite agent-flow\n- merge-landing: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite merge-landing\n- state-steering: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite state-steering\n- plan-scenarios: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite plan-scenarios",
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
  // goal
  {
    name: "checkout",
    level: "goal",
    meaning: "Path to the goal's stable checkout (the integration worktree).",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/checkout",
  },
  {
    name: "class_path",
    level: "goal",
    meaning:
      "Path to the goal's `class.yaml` classification file beside the plan.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/class.yaml",
  },
  {
    name: "code_map_path",
    level: "goal",
    meaning:
      "Absolute path to the goal's code map, written by the bigger-goal scout step and read by the front.",
    sample: "dry-run code_map_path",
  },
  {
    name: "digest_out_path",
    level: "goal",
    meaning:
      "Path where this iteration's digest must be written, where the script has already written its cost-and-turn table.",
    sample: "",
  },
  {
    name: "digest_path",
    level: "goal",
    meaning: "Path to the previous launch's digest, empty on a first launch.",
    sample: "",
  },
  {
    name: "digest_rel",
    level: "goal",
    meaning: "Goal-relative path to this iteration's `digest.md`.",
    sample: "iterations/1/digest.md",
  },
  {
    name: "epic",
    level: "goal",
    meaning: "The epic name this turn serves, empty for the top-level context.",
    sample: "dry-run-epic",
  },
  {
    name: "goal_dir",
    level: "goal",
    meaning:
      "Path to the goal directory holding the plan, tasks, mailbox and iterations.",
    sample: "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run",
  },
  {
    name: "holds_dir",
    level: "goal",
    meaning:
      "Directory holding one `<id>.yaml` hold file per steer or concern.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/mailbox/holds",
  },
  {
    name: "infra_path",
    level: "goal",
    meaning:
      "Path of the `infra.yaml` this turn writes, naming each gate's command, tier and observed status.",
    sample: "dry-run infra_path",
  },
  {
    name: "intent_path",
    level: "goal",
    meaning: "Path to the goal's `intent.md`.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/intent.md",
  },
  {
    name: "outcome_path",
    level: "goal",
    meaning: "Path where this turn's outcome file must be written.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/outcome.yaml",
  },
  {
    name: "pack_path",
    level: "goal",
    meaning:
      "Path to this iteration's (or epic's) context pack; empty when the turn runs before the pack is written.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/pack.md",
  },
  {
    name: "parent_plan_path",
    level: "goal",
    meaning:
      "Path to the top architect's `plan.md`, read-only to a subarchitect.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/plan.md",
  },
  {
    name: "plan_path",
    level: "goal",
    meaning:
      "Path to the current plan file (the goal's `plan.md`, or an epic's plan).",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/plan.md",
  },
  {
    name: "plans",
    level: "goal",
    meaning:
      "Active plans this turn owns or checks, one `- goal: <path>` or `- epic <epic>: <path>` line each.",
    sample:
      "- goal: /home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/plan.md",
  },
  {
    name: "records_dir",
    level: "goal",
    meaning: "Path to the kernel records root outside the goal directory.",
    sample:
      "/home/slava/aiexp/.factory-worktrees/agentic-swarm/agentic-swarm-20c98a06/.records/dry-run",
  },
  {
    name: "schemas_dir",
    level: "goal",
    meaning:
      "Directory holding the JSON Schema file for every kernel-owned artifact and each narrowed outcome contract.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/schemas",
  },
  {
    name: "tasks_dir",
    level: "goal",
    meaning: "Directory holding one `<slug>.md` task file per task.",
    sample: "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/tasks",
  },
  {
    name: "transcripts_dir",
    level: "goal",
    meaning: "Path to the session transcripts directory outside the repo.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/transcripts",
  },
  // iteration
  {
    name: "concerns",
    level: "iteration",
    meaning:
      "Undisposed concerns no concern turn has judged yet, plus the debts to close or own, one per line.",
    sample: "none",
  },
  {
    name: "context_data_path",
    level: "iteration",
    meaning:
      "Path to this iteration's derived status JSON that the pack preparer reads.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/status.json",
  },
  {
    name: "digest",
    level: "iteration",
    meaning: "Trimmed markdown content of this launch's `digest.md`.",
    sample: "# Launch digest\n\nNo findings.",
  },
  {
    name: "epic_scoped",
    level: "iteration",
    meaning:
      "`true` for an epic's PM or subarchitect turn, `false` for the top.",
    sample: "dry-run epic_scoped",
  },
  {
    name: "epics_attributable",
    level: "iteration",
    meaning:
      "`true` when the top PM of a depth-2 goal may attribute a steer to epics, `false` otherwise.",
    sample: "dry-run epics_attributable",
  },
  {
    name: "existing_tasks",
    level: "iteration",
    meaning:
      "Open task files as `- slug | status | hash | deps: a,b` lines (`none` when no open task), so a turn never re-issues an open slug; closed tasks are history in the pack.",
    sample: "none",
  },
  {
    name: "finding_count",
    level: "iteration",
    meaning:
      "Total number of findings this review round must mark, every number `1..finding_count` appearing once.",
    sample: "1",
  },
  {
    name: "gate_record_path",
    level: "iteration",
    meaning:
      "Path to the `end.yaml` of the newest record that ran gates, `none recorded` when no gate has run.",
    sample:
      "/home/slava/aiexp/.factory-worktrees/agentic-swarm/agentic-swarm-20c98a06/.records/dry-run/dry-run-checks",
  },
  {
    name: "iteration",
    level: "iteration",
    meaning: "1-based number of the current launch iteration.",
    sample: "1",
  },
  {
    name: "launch_id",
    level: "iteration",
    meaning: "Identifier of the previous launch being summarised.",
    sample: "dry-run",
  },
  {
    name: "mode",
    level: "iteration",
    meaning:
      "PM turn mode: `plan`, `steer`, `stall`, `concerns`, or `plan-check`.",
    sample: "plan",
  },
  {
    name: "open_concerns",
    level: "iteration",
    meaning:
      "One batch (blocking first, then oldest) of undisposed concerns sent to this checker plus open debt, with id, kind, calibration, source and holds, a held-back count when more remain, `none` when empty; disposed concerns leave the prompt and stay in the pack and records.",
    sample: "dry-run open_concerns",
  },
  {
    name: "pass",
    level: "iteration",
    meaning:
      "Hierarchy consult pass: `report` before the top's turn, `direction` on the top-down consult after it, `parallel` at a dispatch wave end.",
    sample: "dry-run pass",
  },
  {
    name: "plan_checks",
    level: "iteration",
    meaning:
      "Plan-checker follow-ups for this iteration, one entry per slug, `none` except on a plan-check turn.",
    sample: "none",
  },
  {
    name: "plan_diff",
    level: "iteration",
    meaning:
      "Diff of the plan keyed by task slug against the previous derived plan, `none` on the first iteration or when the previous plan is missing.",
    sample: "dry-run plan_diff",
  },
  {
    name: "plan_notes",
    level: "iteration",
    meaning: "Numbered plan notes following the technical findings, or `none`.",
    sample: "none",
  },
  {
    name: "pm_edit_rules",
    level: "iteration",
    meaning:
      "The PM edit rules for this turn's mode from the one rule table the validator enforces, one `- [pm/<id>] <rule>` line per rule.",
    sample: "dry-run pm_edit_rules",
  },
  {
    name: "pm_mode",
    level: "iteration",
    meaning:
      "Which PM mode section this turn renders: `derive`, `steer`, `stall`, `concerns`, `stall-concerns`, or `plan-check`.",
    sample: "derive",
  },
  {
    name: "reviewers",
    level: "iteration",
    meaning: "The reviewer aliases that delivered the findings this iteration.",
    sample: "plan-reviewer",
  },
  {
    name: "stalls",
    level: "iteration",
    meaning:
      "This iteration's undecided parks, one entry per slug with cause, records, branch and spent turns, `none` except on a stall turn.",
    sample: "none",
  },
  {
    name: "steer",
    level: "iteration",
    meaning:
      "The single pending steer as `- <id> (<relPath>):` plus its full indented text, `none` when there is none.",
    sample: "none",
  },
  {
    name: "steers",
    level: "iteration",
    meaning:
      "Pending steers as `- id (file):` lines with their full indented text, `none` when empty.",
    sample: "none",
  },
  {
    name: "steers_index",
    level: "iteration",
    meaning:
      "Pending steers as an index of `- id (file): first line` entries, `none` when empty.",
    sample: "none",
  },
  {
    name: "subarchitects",
    level: "iteration",
    meaning:
      "One row per selected epic: epic id, agent `subarchitect`, and the exact spawn name the script steers.",
    sample: "- epic `dry-run` — agent `subarchitect`, name `subarchitect-1`",
  },
  {
    name: "task_changes",
    level: "iteration",
    meaning:
      "Open-task changes since the last accepted derive turn as annotated `- slug | status | hash | deps: a,b` lines (added, status/deps/material changes, removed from open), `none` when unchanged; the full open list when no baseline is paired with the resumed session.",
    sample: "none",
  },
  {
    name: "task_count",
    level: "iteration",
    meaning: "Number of open and ready tasks in the goal at this iteration.",
    sample: "24",
  },
  {
    name: "technical_findings",
    level: "iteration",
    meaning: "Numbered technical findings `1..N`, or `none`.",
    sample: "1. sample technical finding",
  },
  {
    name: "turn",
    level: "iteration",
    meaning:
      "Whether this is a new goal's `first` turn, a `relaunch`, or an ordinary `boundary` turn.",
    sample: "boundary",
  },
  // task
  {
    name: "base_hash",
    level: "task",
    meaning:
      "The commit hash the judged range starts at: the task's base, or the prior round's commit on a resumed acceptance or review.",
    sample: "0000000",
  },
  {
    name: "branch",
    level: "task",
    meaning: "The task branch this turn continues or merges, empty when none.",
    sample: "factory-task/dry-run",
  },
  {
    name: "dep_findings",
    level: "task",
    meaning:
      "`- <slug>: <finding>` lines for this task's finished knowledge-task deps, empty when it has none.",
    sample: "",
  },
  {
    name: "env_notes",
    level: "task",
    meaning:
      "This task file's environment notes as `- ` bullet lines, empty when it has none.",
    sample: "",
  },
  {
    name: "front_pack",
    level: "task",
    meaning:
      "Path to the front's context pack for a front-classified goal, empty when no front turn classified this task.",
    sample: "",
  },
  {
    name: "integration_head",
    level: "task",
    meaning:
      "Short hash of the current integration (goal) head this branch must absorb.",
    sample: "1111111",
  },
  {
    name: "milestone_limits",
    level: "task",
    meaning:
      "This task's milestone `limits:` line from the plan, empty when the task or milestone has none.",
    sample: "",
  },
  {
    name: "prior_concerns",
    level: "task",
    meaning:
      "Undismissed concerns raised by implementer and QA turns on this task, empty when none.",
    sample: "",
  },
  {
    name: "prior_findings",
    level: "task",
    meaning:
      "The last acceptance's or review's numbered summary, findings and concerns for this task, empty before the first acceptance.",
    sample: "",
  },
  {
    name: "task_path",
    level: "task",
    meaning: "Path to this task's file (frontmatter plus brief).",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/tasks/dry-run.md",
  },
  {
    name: "worktree",
    level: "goal",
    meaning:
      "Path to the worktree this turn works in: the task worktree, or the goal checkout for a plan review.",
    sample: "/home/slava/aiexp/agentic-swarm/.factory/worktrees/dry-run",
  },
  {
    name: "worktrees",
    level: "task",
    meaning:
      "Every repo's task worktree as `<repo id>: <path>`, comma-separated, empty on a one-repo project.",
    sample: "",
  },
  // turn
  {
    name: "alias",
    level: "turn",
    meaning: "The alias (harness/model selection) running this turn's rung.",
    sample: "pm",
  },
  {
    name: "annotate",
    level: "turn",
    meaning:
      "`true` when an intent triage turn adds `[[Slug]]` annotations in place, `false` on a steer turn.",
    sample: "dry-run annotate",
  },
  {
    name: "base_gates",
    level: "turn",
    meaning:
      "The base tree's recorded gate result — commit plus `green`, the pre-existing failing checks, or `not recorded` — one line per repo on a manifest project.",
    sample: "not recorded",
  },
  {
    name: "checks_log",
    level: "turn",
    meaning:
      "The latest checks record's directory, or `unknown` when there is no checks record.",
    sample: "unknown",
  },
  {
    name: "checks_result",
    level: "turn",
    meaning:
      "The latest checks record's failing-check text, `pass` when green, `no checks run` when there is no checks record.",
    sample: "no checks run",
  },
  {
    name: "checks_tree",
    level: "turn",
    meaning:
      "The checked tree's hash, or `unknown` when there is no checks record.",
    sample: "unknown",
  },
  {
    name: "cleanliness_revision",
    level: "turn",
    meaning:
      "`true` when this turn is a cleanliness revision turn, selecting the cleanliness-revision fragment.",
    sample: "false",
  },
  {
    name: "conflicts",
    level: "turn",
    meaning:
      "The conflicted paths in this merge, comma-separated, or `none` when the merge needs no resolution.",
    sample: "none",
  },
  {
    name: "current_infra",
    level: "turn",
    meaning: "Contents of the existing `infra.yaml`, or `none` when absent.",
    sample: "dry-run current_infra",
  },
  {
    name: "deliverable",
    level: "turn",
    meaning:
      "The product this turn must deliver, as named by the process config or the step.",
    sample: "outcome",
  },
  {
    name: "done_allowed",
    level: "turn",
    meaning:
      "`true` when a bare `status: done` delivers with no verdict or decision required, else `false`.",
    sample: "true",
  },
  {
    name: "escalated",
    level: "turn",
    meaning:
      '`"true"` when this rung holds an escalated mandate, empty otherwise.',
    sample: "true",
  },
  {
    name: "findings",
    level: "turn",
    meaning:
      "The previous acceptance round's summary and findings for this task (or the latest acceptance or red-check handoff), empty before the first acceptance.",
    sample: "1. sample finding from the previous acceptance round",
  },
  {
    name: "fix_dispositions",
    level: "turn",
    meaning:
      "The current fix round's summary plus one numbered reply per prior finding or concern, empty in round 1 without a cleanliness revision.",
    sample: "",
  },
  {
    name: "fold_validity_ask",
    level: "iteration",
    meaning:
      "The validity ask a folded task's brief carries after its concern text, supplied verbatim by the kernel.",
    sample: "dry-run fold_validity_ask",
  },
  {
    name: "gate_log_path",
    level: "turn",
    meaning:
      "Path to the gate log of the red this branch must repair, `none` when no gate repair is needed.",
    sample: "dry-run gate_log_path",
  },
  {
    name: "gate_results",
    level: "turn",
    meaning:
      "One `- <gate>: green|red — <summary>` line per slow gate that ran, or `no slow gate ran`.",
    sample: "dry-run gate_results",
  },
  {
    name: "goal_head",
    level: "turn",
    meaning: "The goal branch head commit this turn resets the checkout to.",
    sample: "dry-run goal_head",
  },
  {
    name: "head_hash",
    level: "turn",
    meaning:
      "Commit hash at the head of the task branch after the latest turn.",
    sample: "1111111",
  },
  {
    name: "incident_evidence",
    level: "turn",
    meaning:
      "Gate timeout, cannot-start, or kernel-exception evidence for this incident turn, `none` during goal-start ingestion.",
    sample: "dry-run incident_evidence",
  },
  {
    name: "intent_edit_rules",
    level: "turn",
    meaning:
      "The intent turn's edit-scope rule from the one rule table: edit only the intent file, never the pointer note.",
    sample: "dry-run intent_edit_rules",
  },
  {
    name: "last_call",
    level: "turn",
    meaning:
      "`true` when this is the step's last acceptance, review or decide call, after which `changes` is refused.",
    sample: "false",
  },
  {
    name: "max_rounds",
    level: "turn",
    meaning:
      "This step's total acceptance or review calls: its change-request bound plus the last call.",
    sample: "3",
  },
  {
    name: "model",
    level: "turn",
    meaning: "Model ID behind the turn's alias.",
    sample: "dry-run-model",
  },
  {
    name: "name",
    level: "turn",
    meaning:
      "Assignment file basename under `bootstrap/assignments/<name>.md`.",
    sample: "dry-run",
  },
  {
    name: "outcome_schema_path",
    level: "iteration",
    meaning:
      "Absolute path of the JSON Schema file this turn's outcome is validated against: the step's narrowed `outcome-<contract>.schema.json`, or the generic `outcome.schema.json` when the step has no narrowed contract.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/schemas/outcome.schema.json",
  },
  {
    name: "pack_heading",
    level: "turn",
    meaning:
      "Review section heading appended to the pack (`Codebase review` or `Status review`).",
    sample: "dry-run pack_heading",
  },
  {
    name: "pending_signal",
    level: "turn",
    meaning:
      "The raised signal as `<kind>: <evidence>`, the sentence the kernel would have parked with.",
    sample: "dry-run pending_signal",
  },
  {
    name: "remedy",
    level: "turn",
    meaning:
      "What a crashed turn's relaunch must change, from the crash's log evidence (`redirect-output`); empty when the crash named none.",
    sample: "redirect-output",
  },
  {
    name: "reason",
    level: "turn",
    meaning:
      "Why this turn runs: `relaunch` after an interruption, `fallback` for a continuing tier, or `trivial` in the front's session.",
    sample: "relaunch",
  },
  {
    name: "repair",
    level: "iteration",
    meaning:
      "The script validator's findings from the previous ask, empty on the first ask.",
    sample: "",
  },
  {
    name: "report_path",
    level: "turn",
    meaning:
      "Repo-relative path a spike commits its finding to, empty on a development or `nogit` task.",
    sample: "",
  },
  {
    name: "resume_note",
    level: "turn",
    meaning:
      "Follow-up notice for a relaunched or trivial turn naming the task branch and resume fragment, empty on a de-novo turn.",
    sample: "",
  },
  {
    name: "retry",
    level: "turn",
    meaning:
      '`"true"` when this rung is a fresh rolled-back retry, empty otherwise.',
    sample: "true",
  },
  {
    name: "review_id",
    level: "turn",
    meaning:
      "Review step id keying the architect's `statusReviewAnswers` (`codebasereview` or `statusreview`).",
    sample: "dry-run review_id",
  },
  {
    name: "review_label",
    level: "turn",
    meaning: "Review label for the pack pointer line (`codebase` or `status`).",
    sample: "dry-run review_label",
  },
  {
    name: "role",
    level: "turn",
    meaning:
      "Name of the prompt (role) whose turn missed its deliverable or settled no outcome.",
    sample: "implementer",
  },
  {
    name: "round",
    level: "turn",
    meaning:
      "1-based call number of this step's own acceptance or review budget.",
    sample: "1",
  },
  {
    name: "session_cwd",
    level: "turn",
    meaning: "Directory the resumed session's tools run in, on trivial turns.",
    sample: "/home/slava/aiexp/agentic-swarm/.factory/worktrees/dry-run",
  },
  {
    name: "signal_key",
    level: "turn",
    meaning:
      "Pending signal's key suffixing its `decider/signal/<key>` and `decider/verdict/<key>` fragments, empty when the turn has no signal.",
    sample: "gates-task",
  },
  {
    name: "summary",
    level: "turn",
    meaning: "Check summary naming the problem and the report path.",
    sample: "dry-run summary",
  },
  {
    name: "triage_note",
    level: "turn",
    meaning:
      "Front's note that the goal intent carries no `[[Slug]]` annotations, empty on a steer turn.",
    sample: "dry-run triage_note",
  },
  {
    name: "upscope_ask",
    level: "turn",
    meaning:
      "Standalone escalation ask for the last agent of a reviewer-less task, answered `upscope: yes|no`, empty otherwise.",
    sample: "",
  },
  {
    name: "upscope_raise",
    level: "turn",
    meaning:
      "The open upscope raise from an earlier round this fix round carries, as `round <n>: <summary>`, empty when none is open.",
    sample: "",
  },
];
