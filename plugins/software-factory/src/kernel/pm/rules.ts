import type { TaskFile } from "../types.js";
import type { PmRule, PmRuleId, PmScope, PmTurnMode } from "./types.js";

/** Modes whose turns decide parked or tech lead-followed slugs. */
const DECISION_MODES: readonly PmTurnMode[] = [
  "stall",
  "plan-check",
  "stall-concerns",
];

const STEER_MODES: readonly PmTurnMode[] = ["steer"];

const CONCERN_MODES: readonly PmTurnMode[] = ["concerns", "stall-concerns"];

const CONCERN_ONLY_MODES: readonly PmTurnMode[] = ["concerns"];

const FOLD_MODES: readonly PmTurnMode[] = [
  "concerns",
  "stall-concerns",
  "plan-check",
];

const PLAN_CHECK_MODES: readonly PmTurnMode[] = ["plan-check"];

export const PM_RULES = [
  {
    id: "plan-read-only",
    text: "Never edit or create a plan file; only the architect edits the plan.",
  },
  {
    id: "frozen-readonly",
    text: "A task whose status is `merged` or `finished` is frozen (read-only): never edit or recreate it; rework it only through a new task with its own slug — a change no bullet or milestone states files nothing and records a concern instead.",
  },
  {
    id: "spent-slug",
    text: "A `cancelled` slug is spent: never edit or reuse it.",
  },
  {
    id: "kernel-repair",
    text: "Never edit a kernel-authored `cicd-repair` task; the kernel owns it.",
  },
  {
    id: "no-delete",
    text: "Never delete a task file: a task leaves only through the plan's `cancelled:` line or a PM decision, and tasks marked `steer <id>`, `stall <n>`, `concern <n>` or `plan-check <n>` are not in the plan — leave them.",
  },
  {
    id: "epic-scope",
    text: "An epic PM writes only its own epic's tasks; the goal's and other epics' tasks belong to their own PMs.",
  },
  {
    id: "steer-provenance",
    modes: STEER_MODES,
    text: 'Only `task` and `spike` steers create tasks, and a created task carries `source: "steer: <claimed steer id>"`.',
  },
  {
    id: "spike-one",
    modes: STEER_MODES,
    text: "A `spike` steer writes exactly one standalone task carrying its provenance.",
  },
  {
    id: "steer-writes",
    modes: STEER_MODES,
    text: "A `task` steer changes a task file — amend a pending task or write a rework with steer provenance; `intent`, `architect` and `stall` steers write no task file.",
  },
  {
    id: "concern-filed",
    modes: CONCERN_MODES,
    text: "A concern follow-up names its milestone and cites the concern key in `concerns:`.",
  },
  {
    id: "fold-pending",
    modes: CONCERN_MODES,
    text: "A concern folds only into a pending or ready task that has not started.",
  },
  {
    id: "concern-key",
    modes: CONCERN_MODES,
    text: "Every concern key a task gains names a listed open concern or debt id.",
  },
  {
    id: "fold-brief",
    modes: FOLD_MODES,
    text: "A folded or cited concern's brief carries the concern text with the validity ask.",
  },
  {
    id: "fold-only",
    modes: CONCERN_MODES,
    text: "A fold adds only the concern or debt key and its text with the validity ask: it never re-derives the brief or changes the task's other fields.",
  },
  {
    id: "concern-scope",
    modes: CONCERN_ONLY_MODES,
    text: 'This turn decides only the listed concerns and debts: fold a listed concern into a pending or ready task that has not started, file its follow-up (`source: "concern: <iteration>"` citing the concern), or close, forward or block it with a hold. It derives no plan bullet, re-derives no brief and edits no other task; derivation is the boundary derive turn\'s work, so a concern asking for it is forwarded, not derived here.',
  },
  {
    id: "dep-fix",
    modes: PLAN_CHECK_MODES,
    text: "A `missing-dep` continue may drop dead deps from its own slug's list — deps on missing or cancelled tasks or milestones — and adds none.",
  },
  {
    id: "dep-rewrite",
    modes: PLAN_CHECK_MODES,
    text: "A `missing-dep` continue may instead write the dead dep as a new task carrying its name; a left slug writes nothing.",
  },
  {
    id: "bound-decision",
    modes: DECISION_MODES,
    text: "A frozen or spent slug cannot be amended or cancelled again.",
  },
  {
    id: "amend-budget",
    modes: DECISION_MODES,
    text: "An amend spends one of `limits.parkAmends` for its slug this iteration; at the limit amend is refused — choose `replace`, `split`, `cancel` or `leave`.",
  },
  {
    id: "held-amend",
    modes: DECISION_MODES,
    text: "Never amend a slug held by a pending steer; `cancel` and `leave` stay open for it.",
  },
  {
    id: "amend-edits",
    modes: DECISION_MODES,
    text: "Only `amend` edits a parked task's own file: rewrite it and bump `revision` by one; every other decision keeps that file as it was.",
  },
  {
    id: "amend-changes",
    modes: DECISION_MODES,
    text: "An amend must change its slug's file; an unchanged amend is refused.",
  },
  {
    id: "replace-one",
    modes: DECISION_MODES,
    text: "`replace` writes exactly one new task naming the parked slug as `base:`; a fresh task without `base:` may claim the park only by keeping its done-when.",
  },
  {
    id: "split-many",
    modes: DECISION_MODES,
    text: "`split` writes at least two new tasks, each naming the parked slug as `base:` and carrying its own done-when.",
  },
  {
    id: "no-write-route",
    modes: DECISION_MODES,
    text: "`cancel` and `leave` write no task file for their slug.",
  },
  {
    id: "new-task-claim",
    modes: DECISION_MODES,
    text: "A new task must name its `base:` a slug this turn routes `replace` or `split`, or claim a replace park by keeping its done-when; it never continues a slug routed any other way.",
  },
] as const satisfies readonly PmRule[];

/** The rule the intent turn's edits are judged by, stated in its prompt. */
export const INTENT_EDIT_RULE: PmRule = {
  id: "intent-edit-scope",
  text: "Intent agent: carry one steer into the intent, or add the slug annotations triage found missing. Edit only the intent file — never the plan, a task file, the code or anything else. When the goal's note names a repo file as the intent's source of truth, `intent_path` is that file; never edit the pointer note.",
};

/** A validator finding naming its rule: `[pm/<id>] <detail>`. */
export function pmRuleFinding(id: PmRuleId, detail: string): string {
  return `[pm/${id}] ${detail}`;
}

/** A finding naming its rule: `[intent/<id>] <detail>`. */
export function intentRuleFinding(detail: string): string {
  return `[intent/${INTENT_EDIT_RULE.id}] ${detail}`;
}

/** The prompt lines for one mode: every rule that applies to it. */
export function pmRulesPrompt(mode: PmTurnMode): string {
  const rules: readonly PmRule[] = PM_RULES;
  return rules
    .filter((rule) => rule.modes === undefined || rule.modes.includes(mode))
    .map((rule) => `- [pm/${rule.id}] ${rule.text}`)
    .join("\n");
}

/**
 * A scoped PM writes only its own scope's tasks: an epic PM's new or edited
 * task belongs to that epic, never another epic or the goal. The goal PM is
 * not narrowed here; it owns the goal and sees every epic's tasks.
 */
export function scopeWriteFindings(
  scope: PmScope,
  before: ReadonlyMap<string, string>,
  texts: ReadonlyMap<string, string>,
  tasks: readonly TaskFile[],
): string[] {
  const epic = scope.kind === "epic" ? scope.epic : undefined;
  if (epic === undefined) return [];
  return tasks
    .filter(
      (task) =>
        before.get(task.slug) !== texts.get(task.slug) && task.epic !== epic,
    )
    .map((task) =>
      pmRuleFinding(
        "epic-scope",
        `task "${task.slug}" is ${task.epic ? `epic ${task.epic}'s` : "goal-level work"}; the PM for epic ${epic} writes only epic ${epic} tasks`,
      ),
    );
}
