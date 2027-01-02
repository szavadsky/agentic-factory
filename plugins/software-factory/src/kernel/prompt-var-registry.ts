/**
 * Every variable a template can reference, with its scope level and the sample
 * the contract check and the dry run render it with. Levels nest launch > goal
 * > iteration > task > turn: a value is computed at its level and visible to
 * every deeper one. What a value means is written only in the templates that
 * render it, never here.
 */

const SAMPLES_BY_LEVEL = {
  launch: {
    author: "implementer",
    class_types:
      "`trivial` for trivial, `development` or `analysis` or `computer-use` or `noqa` for task",
    depth: "2",
    gate_commands:
      "- typecheck: cd plugins/software-factory && bun run typecheck\n- tests: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite fast\n- format: cd plugins/software-factory && bun run format\n- lint: cd plugins/software-factory && bun run lint\n- schema-validation: cd plugins/software-factory && bun run schema-validation\n- package-gates: plugins/software-factory/scripts/gates.sh plugins/software-factory fast\n- agent-flow: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite agent-flow\n- merge-landing: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite merge-landing\n- state-steering: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite state-steering\n- plan-scenarios: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite plan-scenarios\n- kernel-contracts: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite kernel-contracts\n- runtime-harness: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite runtime-harness\n- cli-tooling: cd plugins/software-factory && bun scripts/run-tests-cached.ts --suite cli-tooling",
    gate_tiers: "dry-run gate_tiers",
    intent_edit_rules: "dry-run intent_edit_rules",
    milestone_fields:
      "`serves:`, `done:`, `direction:`, `outline:`, `known issues:`, `options:`, `limits:`, `after:`",
    multirepo_note: "",
    outcome_example_path: "dry-run outcome_example_path",
    project_type: "software",
    saga_reminder:
      "## Consider a saga or TBD slugs\n\nThis goal holds 24 tasks, past the 20 threshold. Weigh two options against the pack's `Scope:` line in the code-map section, shown even when collapsed. A saga: layered work runs as one epic per layer, each with its own plan and depth-2 subarchitect, registered in `plan.md`. The alternative: one plan for the slugs you can plan now, the rest listed as TBD slugs in `delivery-status.md` until a later iteration. The choice is yours; a goal that does neither stays one plan.\n\n",
    setup_command:
      "bun install --cwd plugins/software-factory --frozen-lockfile --silent",
    slow_gates: "",
    slow_prompt_path: "dry-run slow_prompt_path",
    slow_prompt_summary: "dry-run slow_prompt_summary",
    task_frontmatter:
      "```yaml\nslug: namespaced kebab-case, matches the file name\ntitle: one line\ntype: one of the configured task types; it supplies flow, kind and schema\ndeps: [a task slug or milestone slug that must land first]\nrelatedIntentSlugs: []  # the goal intent's [[Slug]]s this task serves, without brackets, copied from the plan bullet's reqs; empty for foundational or exploratory work\nepic: the epic that owns this task; absent means goal-level work  # optional\ntier: default, or a run-config alias  # optional\nrevision: one more than the parked revision when amending  # optional\nbase: the parked slug this continues  # optional\nmilestone: plan milestone slug  # optional\nconcerns: []  # optional; concern keys or debt ids this task owns; an owned item leaves the architect pack while the task is open\nsource: plan heading, front, steer, stall or plan-check turn\ndesign: []  # plan headings carried verbatim, optional `#Lstart-Lend`\nenvNotes: [one environment fact, flake or workaround]  # optional; infra facts, known flakes and workarounds for this task's implementer turns\nrepairTurns: outcome-repair turns for this task's turns  # optional\nturnMinutes: per-turn wall bound in minutes  # optional\nadvisory: this task's checks are advisory: recorded and shown, never blocking  # optional\nfixes: [one concern id]  # optional; tester concern ids this task fixes; their hold skips it\nsimpleUpscope: true for a simple first upscope skipping tech lead review  # optional\n```",
    task_types:
      "delivery — issue when: the work changes the repo and lands through QA and review\n- development (flow: implement-review, kind: development, schema: outcome, use when: change meant to land in the repo and merge after QA and review)\n- computer-use (flow: computer-use, kind: development, schema: outcome, use when: a delivery that needs browser tests — implementer, a browser acceptance turn, then QA and review)\n- noqa (flow: noqa, kind: development, schema: outcome, use when: docs-only work with no functional changes — implementer and reviewer without QA, escalation allowed)\n- trivial (flow: just-implement, kind: development, schema: outcome, use when: small fully understood change with one implement turn and no acceptance step)\n\nknowledge — issue when: the next decision needs an answer, a finding or a report rather than a merged change\n- spike (flow: spike, kind: spike, schema: outcome, use when: question only evidence answers — finished with findings and never merged)\n- fact-finder (flow: fact-find, kind: spike, schema: outcome, nogit: true, use when: document behavior or research libraries and best practices — one researcher turn, its file may live outside git)\n- poc (flow: poc, kind: spike, schema: outcome, nogit: true, use when: explore an approach without production intent — implementer and reviewer, its product may live outside git)\n- analysis (flow: analysis, kind: development, schema: outcome, nogit: true, use when: focused tradeoff or demarcation analysis — a researcher turn then review; finishes with its report when it commits nothing, merges when it changes the tree)\n\nbarrier — issue when: later work must wait for an operator action such as a build promotion\n- promote (flow: spike, kind: spike, schema: outcome, nogit: true, promote: true, use when: an operator barrier — landing this batch needs a build promotion before the work depending on it starts; the launch drains and stops so the operator promotes, then a relaunch continues)",
    threshold: "20",
    tiers: "none",
    validate_cmd:
      "/home/slava/.bun/bin/bun /home/slava/aiexp/agentic-swarm/plugins/software-factory/bin/factory.ts validate",
  },
  goal: {
    checkout:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/checkout",
    class_path:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/class.yaml",
    code_map_path: "dry-run code_map_path",
    consult: "brief",
    consult_ask_path: "dry-run consult_ask_path",
    concern_history_path: "dry-run concern_history_path",
    digest_out_path: "",
    digest_path: "",
    epic: "dry-run-epic",
    goal_dir: "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run",
    holds_dir:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/mailbox/holds",
    infra_path: "dry-run infra_path",
    intent_path:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/intent.md",
    outcome_path:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/outcome.yaml",
    pack_path:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/pack.md",
    parent_plan_path:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/plan.md",
    plan_path:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/plan.md",
    plans:
      "- goal: /home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/plan.md",
    records_dir:
      "/home/slava/aiexp/.factory-worktrees/agentic-swarm/agentic-swarm-20c98a06/.records/dry-run",
    reports_dir:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/reports",
    schemas_dir:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/schemas",
    status_path:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/status.json",
    tasks_dir:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/tasks",
    transcripts_dir:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/transcripts",
    worktree: "/home/slava/aiexp/agentic-swarm/.factory/worktrees/dry-run",
  },
  iteration: {
    assessment_path:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/iterations/1/assessment.md",
    broken_artifacts:
      '- task file "beta.md" quarantined at tasks/quarantine/beta.md: missing frontmatter',
    concerns_path: "dry-run concerns_path",
    concerns_summary: "dry-run concerns_summary",
    context_data_path:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/status.json",
    digest_summary: "dry-run digest_summary",
    epic_scoped: "dry-run epic_scoped",
    epics_attributable: "dry-run epics_attributable",
    existing_tasks_path: "dry-run existing_tasks_path",
    existing_tasks_summary: "dry-run existing_tasks_summary",
    finding_count: "1",
    gate_record_path:
      "/home/slava/aiexp/.factory-worktrees/agentic-swarm/agentic-swarm-20c98a06/.records/dry-run/dry-run-checks",
    iteration: "1",
    launch_id: "dry-run",
    live_steer: "dry-run live_steer",
    mode: "plan",
    open_concerns_path: "dry-run open_concerns_path",
    open_concerns_summary: "dry-run open_concerns_summary",
    follow_up_reviews_path: "dry-run follow_up_reviews_path",
    follow_up_reviews_summary: "dry-run follow_up_reviews_summary",
    execution_review_path: "dry-run execution_review_path",
    execution_review_summary: "dry-run execution_review_summary",
    queue_dir: "dry-run queue_dir",
    pass: "dry-run pass",
    plan_checks: "none",
    plan_diff_path: "dry-run plan_diff_path",
    plan_diff_summary: "dry-run plan_diff_summary",
    plan_notes: "none",
    ladder_reasons: "- dry-run ladder reason",
    pm_edit_rules: "dry-run pm_edit_rules",
    pm_mode: "derive",
    repair_turn: "1",
    repair_turns: "2",
    reviewers: "plan-reviewer",
    stalls: "none",
    steer_path: "dry-run steer_path",
    steer_summary: "dry-run steer_summary",
    steers_path: "dry-run steers_path",
    steers_index: "none",
    task_changes_path: "dry-run task_changes_path",
    task_changes_summary: "dry-run task_changes_summary",
    task_count: "24",
    technical_findings_path: "dry-run technical_findings_path",
    technical_findings_summary: "dry-run technical_findings_summary",
    turn: "boundary",
    fold_validity_ask_path: "dry-run fold_validity_ask_path",
    fold_validity_ask_summary: "dry-run fold_validity_ask_summary",
    outcome_schema_path:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/schemas/outcome.schema.json",
    repair_path: "dry-run repair_path",
    repair_summary: "dry-run repair_summary",
  },
  task: {
    base_hash: "0000000",
    branch: "factory-task/dry-run",
    delivery_shape: "development",
    dep_findings_path: "dry-run dep_findings_path",
    dep_findings_summary: "dry-run dep_findings_summary",
    env_notes: "",
    front_pack: "",
    integration_head: "1111111",
    milestone_limits: "",
    prior_concerns_path: "dry-run prior_concerns_path",
    prior_concerns_summary: "dry-run prior_concerns_summary",
    prior_findings_path: "dry-run prior_findings_path",
    prior_findings_summary: "dry-run prior_findings_summary",
    qa_report_path: "dry-run qa_report_path",
    task_fit_path: "dry-run task_fit_path",
    task_path:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/tasks/dry-run.md",
    worktrees: "",
  },
  turn: {
    alias: "pm",
    base_gates: "not recorded",
    changed_refs:
      "- `/goal/plan.md`: `/goal/.folders/demo/0123456789ab/steps/architect/context/changes/1-plan.md.diff`",
    checks_log: "unknown",
    checks_result: "no checks run",
    checks_tree: "unknown",
    conflicts: "none",
    launch_folder: "/goal/.folders/demo/0123456789ab",
    launch_manifest: "/goal/.folders/demo/0123456789ab/manifest.yaml",
    deliverable: "outcome",
    escalated: "true",
    findings_path: "dry-run findings_path",
    findings_summary: "dry-run findings_summary",
    fix_dispositions: "",
    gate_log_path: "dry-run gate_log_path",
    gate_results: "dry-run gate_results",
    goal_head: "dry-run goal_head",
    head_hash: "1111111",
    incident_evidence: "dry-run incident_evidence",
    last_call: "false",
    max_rounds: "3",
    model: "dry-run-model",
    pending_merges:
      "- repo `demo` (repo root `/repos/demo`): worktree `/wt/demo`, branch `factory-task/demo`, merge head `0000000`, conflicts: `clash.txt`",
    pending_signal: "dry-run pending_signal",
    remedy: "redirect-output",
    reason: "relaunch",
    repair_findings: "- dry-run repair finding",
    report_out_path:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/reports/agent.md",
    report_path: "",
    resume_note: "",
    retry: "true",
    role: "implementer",
    round: "1",
    session_cwd: "/home/slava/aiexp/agentic-swarm/.factory/worktrees/dry-run",
    signal_key: "gates-task",
    summary: "dry-run summary",
    triage_note: "dry-run triage_note",
    upscope_ask: "",
    simple_upscope: "",
    upscope_raise: "",
    validate_invocation: "bun bin/factory.ts validate /goal/outcome.yaml",
  },
};

/** Every prompt variable, widest scope first. */
export const PROMPT_VARS: readonly {
  name: string;
  level: string;
  sample: string;
}[] = Object.entries(SAMPLES_BY_LEVEL).flatMap(([level, samples]) =>
  Object.entries(samples).map(([name, sample]) => ({ name, level, sample })),
);
