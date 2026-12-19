import { formatCause, makeCause } from "../cause.js";
import { DEFAULT_PARK_AMENDS } from "../config.js";
import type { ForwardedConcern } from "../context-pack/types.js";
import {
  contextPackRelPath,
  debtRegisterLine,
  epicContextPackRelPath,
} from "../context-pack.js";
import type { OpenDebt } from "../derive.js";
import type { TurnTarget } from "../flow-context.js";
import {
  formatSteerTurn,
  holdsDir,
  planCheckProvenance,
  type Steer,
  stallProvenance,
  steerProvenance,
} from "../mailbox.js";
import { formatParkDefault, formatParkEvidence } from "../park-route.js";
import { formatPlanDiff, type PlanDocument } from "../plan-file.js";
import { defineLazyPromptVar, type PromptLibrary } from "../prompts.js";
import { doneWhen, materialHash } from "../task-material.js";
import type {
  Cause,
  KernelRuntime,
  PlanCheckFollowUp,
  State,
  StepRecord,
  TaskFile,
} from "../types.js";
import { integrationHead, taskBranchName } from "../worktree.js";
import { concernTexts, FOLD_VALIDITY_ASK } from "./concern-fold.js";
import type {
  PmTaskBaseline,
  PmTaskBaselineRow,
} from "./plan-sessions-types.js";
import { isFrozenStatus } from "./reconcile.js";
import { pmRulesPrompt } from "./rules.js";
import { registeredEpicNames, scopeEpic } from "./scope.js";
import type {
  PlanSnapshot,
  PmMandate,
  PmScope,
  PmTurnMode,
  RunningSlugs,
} from "./types.js";
import { amendsUsed } from "./validation.js";

/** The open set: tasks whose status is neither frozen nor cancelled. */
function openTaskFiles(state: State, tasks: TaskFile[]): TaskFile[] {
  return tasks.filter((task) => {
    const status = state.tasks[task.slug]?.status ?? "new";
    return !isFrozenStatus(status) && status !== "cancelled";
  });
}

/**
 * Open work this turn must decide around; closed tasks are history in the
 * pack, and reconcile refuses a reused frozen/spent slug.
 */
export function existingTasks(
  state: State,
  tasks: TaskFile[],
  running?: RunningSlugs,
): string {
  const open = openTaskFiles(state, tasks);
  if (open.length === 0) return "none";
  return [...open]
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .map((task) =>
      existingTaskLine(state, task, running?.has(task.slug) ?? false),
    )
    .join("\n");
}

/**
 * Snapshot of the open set (the same filter as `existingTasks`), mapping
 * each slug to its status, a copy of its deps, and a content hash with deps
 * excluded so a deps-only change is not also a material change.
 */
export function pmTaskBaseline(
  state: State,
  tasks: TaskFile[],
): PmTaskBaseline {
  const baseline: PmTaskBaseline = {};
  for (const task of openTaskFiles(state, tasks)) {
    baseline[task.slug] = {
      status: state.tasks[task.slug]?.status ?? "new",
      deps: [...task.deps],
      contentHash: materialHash({ ...task, deps: [] }),
    };
  }
  return baseline;
}

function sameDeps(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((dep, index) => dep === sortedB[index]);
}

/** How one open task differs from its baseline row; empty when unchanged. */
function taskChangeAnnotations(
  state: State,
  task: TaskFile,
  before: PmTaskBaselineRow,
): string[] {
  const annotations: string[] = [];
  const status = state.tasks[task.slug]?.status ?? "new";
  // A task the accepted turn itself created is baselined `new` (absent from
  // that turn's state); derive registers it pending/ready next turn. That
  // initial registration is not a change since the creating turn.
  const registered =
    before.status === "new" && (status === "pending" || status === "ready");
  if (before.status !== status && !registered) {
    annotations.push(`status was ${before.status}`);
  }
  if (!sameDeps(before.deps, task.deps)) {
    annotations.push(`deps were: ${before.deps.join(",") || "none"}`);
  }
  if (before.contentHash !== materialHash({ ...task, deps: [] })) {
    annotations.push("material content changed");
  }
  return annotations;
}

/**
 * The open-task changes since `baseline`. With no baseline paired with this
 * session the full open list stands in; otherwise unchanged open tasks are
 * omitted, added and changed tasks are annotated, and tasks that left the
 * open set are listed as removed. `none` when nothing changed.
 */
export function taskChangeDelta(
  state: State,
  tasks: TaskFile[],
  baseline: PmTaskBaseline | undefined,
  running?: RunningSlugs,
): string {
  if (!baseline) {
    const lines = existingTasks(state, tasks, running)
      .split("\n")
      .map((line) => `  ${line}`);
    return [
      "full open task list (no baseline paired with this session):",
      ...lines,
    ].join("\n");
  }
  const open = openTaskFiles(state, tasks).sort((a, b) =>
    a.slug.localeCompare(b.slug),
  );
  const openSlugs = new Set(open.map((task) => task.slug));
  const added: string[] = [];
  const changed: string[] = [];
  for (const task of open) {
    const line = existingTaskLine(
      state,
      task,
      running?.has(task.slug) ?? false,
    );
    const before = baseline[task.slug];
    if (!before) {
      added.push(`${line} (added)`);
      continue;
    }
    const annotations = taskChangeAnnotations(state, task, before);
    if (annotations.length > 0) {
      changed.push(`${line} (${annotations.join("; ")})`);
    }
  }
  const bySlug = new Map(tasks.map((task) => [task.slug, task]));
  const removed: string[] = [];
  for (const slug of Object.keys(baseline).sort()) {
    if (openSlugs.has(slug)) continue;
    if (bySlug.has(slug)) {
      const status = state.tasks[slug]?.status ?? "new";
      removed.push(`- ${slug} (removed from open: status now ${status})`);
    } else {
      removed.push(`- ${slug} (removed from open: task file removed)`);
    }
  }
  const lines = [...added, ...changed, ...removed];
  if (lines.length === 0) return "none";
  return [
    "changes since the last accepted derive turn (unchanged open tasks omitted):",
    ...lines,
  ].join("\n");
}

/** The prompt inputs every PM turn renders, the derive ladder and config steps alike. */
interface PmPromptInput {
  /** Which mode section of the PM prompt this turn renders. */
  mode: PmTurnMode;
  planList: string;
  planDiff?: string;
  tasks: TaskFile[];
  repair: string;
  steers: string;
  stalls: string;
  planChecks: string;
  concerns: string;
  /** Slugs running right now; a fold into one is refused, so the brief names them. */
  running?: RunningSlugs;
  /**
   * Baseline snapshot of the open tasks taken at the last accepted derive
   * turn for this session. When paired, `task_changes` renders only the
   * delta from it; when absent, it renders the full open task list.
   */
  taskBaseline?: PmTaskBaseline;
}

/** The variables a PM-role turn renders, whichever step of the PM flow runs it. */
export function pmTurnVars(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    scope?: PmScope;
    /**
     * The context pack path to render, overriding the iteration's pack.
     * Plan-check turns pass `""` before the boundary writes the pack, or the
     * written pack mid-iteration; other PM turns omit it and name the
     * iteration's pack.
     */
    packPath?: string;
  },
  input: PmPromptInput,
): Record<string, string> {
  const epic = scopeEpic(opts.scope ?? { kind: "goal" });
  const vars: Record<string, string> = {
    iteration: String(opts.iteration),
    pm_mode: input.mode,
    epic: epic ?? "",
    epic_scoped: epic ? "true" : "false",
    intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    pack_path:
      opts.packPath ??
      runtime.store.pathOf({
        area: "goal",
        rel: epic
          ? epicContextPackRelPath(opts.iteration, epic)
          : contextPackRelPath(opts.iteration),
      }),
    plans: input.planList,
    plan_diff: input.planDiff ?? "none",
    tasks_dir: runtime.store.tasks.dir,
    repair: input.repair,
    steers: input.steers,
    holds_dir: holdsDir(runtime.store),
    stalls: input.stalls,
    plan_checks: input.planChecks,
    concerns: input.concerns,
    fold_validity_ask: FOLD_VALIDITY_ASK,
    pm_edit_rules: pmRulesPrompt(input.mode),
  };
  defineLazyPromptVar(vars, "existing_tasks", () =>
    existingTasks(opts.state, input.tasks, input.running),
  );
  defineLazyPromptVar(vars, "task_changes", () =>
    taskChangeDelta(opts.state, input.tasks, input.taskBaseline, input.running),
  );
  defineLazyPromptVar(vars, "epics_attributable", () =>
    scopeEpic(opts.scope ?? { kind: "goal" }) === undefined &&
    registeredEpicNames(runtime).size > 0
      ? "true"
      : "false",
  );
  return vars;
}

/** The plan diff since the last derived plan, or `none` on the first derive. */
export function planDiffPrompt(
  plansBefore: readonly PlanSnapshot[],
  previous: readonly PlanDocument[] | null,
  closed: ReadonlySet<string> = new Set(),
): string {
  const current = plansBefore
    .filter((before) => before.exists)
    .map((before) => ({ rel: before.plan.rel, text: before.text }));
  return formatPlanDiff(current, previous, closed);
}

function existingTaskLine(
  state: State,
  task: TaskFile,
  runningNow: boolean,
): string {
  const status = state.tasks[task.slug]?.status ?? "new";
  const statusLabel = runningNow ? `${status} (running)` : status;
  const deps = task.deps.join(",") || "none";
  return `- ${task.slug} | ${statusLabel} | ${materialHash(task).slice(0, 10)} | deps: ${deps}${provenanceNote(task.source)}`;
}

function provenanceNote(source: string): string {
  const steer = steerProvenance(source);
  if (steer) return ` | steer ${steer} (not in the plan; leave it)`;
  const stall = stallProvenance(source);
  if (stall) return ` | stall ${stall} (not in the plan; leave it)`;
  const check = planCheckProvenance(source);
  return check ? ` | plan-check ${check} (not in the plan; leave it)` : "";
}

export function pmLadderNote(
  prompts: PromptLibrary,
  rung: { alias: string; mandate: PmMandate },
  target: TurnTarget,
  failure: string[],
): string {
  return ladderNote(prompts, "plan", rung, target, failure);
}

function ladderNote(
  prompts: PromptLibrary,
  mode: "plan" | "steer" | "stall" | "concerns" | "plan-check",
  rung: { alias: string; mandate: PmMandate },
  target: TurnTarget,
  failure: string[],
): string {
  return prompts
    .child({
      mode,
      escalated: rung.mandate.startsWith("escalated") ? "true" : "",
      retry: rung.mandate.endsWith("retry") ? "true" : "",
      alias: target.alias,
      model: target.model.id,
      findings: failure.map((reason) => `- ${reason}`).join("\n"),
    })
    .render("pm-ladder")
    .trim();
}

export function steerLadderNote(
  prompts: PromptLibrary,
  rung: { alias: string; mandate: PmMandate },
  target: TurnTarget,
  failure: string[],
): string {
  return ladderNote(prompts, "steer", rung, target, failure);
}

/**
 * The message injected into a PM steer turn when a new steer arrives: the
 * running turn takes it into the same `steerRoutes`, so one turn answers both
 * and no second PM starts. The contract is restated because the steer was not
 * in the turn's opening prompt.
 */
export function steerInjectionNote(
  prompts: PromptLibrary,
  steer: Steer,
): string {
  return prompts
    .child({ steer: formatSteerTurn([steer]) })
    .render("pm-steer-inject")
    .trim();
}

/**
 * One stall entry per parked slug: the cause, this iteration's record paths,
 * the kept branch, spent turns and the done-when the continuation keeps.
 * The integration head lets the PM check a base for conflicts before choosing.
 */
export async function stallBrief(
  runtime: KernelRuntime,
  opts: { iteration: number; state: State; slugs: string[] },
): Promise<string> {
  const facts = await briefFacts(runtime, opts.iteration);
  const lines: string[] = [];
  for (const slug of [...opts.slugs].sort()) {
    lines.push(`- ${slug}`, ...slugFactLines(runtime, facts, opts, slug));
  }
  lines.push(`integration head: ${facts.head}`);
  return lines.join("\n");
}

/**
 * The open concerns a concern turn disposes, one per identity: the id names
 * the hold file, and the rest is what the PM judges. Then the debt register
 * the PM may own, close or leave, and the debts an open task already owns by
 * citation (no mark needed). The listed concerns and debts are one turn's
 * batch; a positive `remainder` closes the brief with a count of the items
 * left for later turns. `none` when no concern waits for a disposition and
 * no debt is open or owned.
 */
export function openConcernBrief(
  concerns: readonly ForwardedConcern[],
  debts: readonly OpenDebt[] = [],
  owned: readonly { debt: OpenDebt; slug: string }[] = [],
  remainder = 0,
): string {
  if (concerns.length === 0 && debts.length === 0 && owned.length === 0)
    return "none";
  const lines = concerns.map(
    (concern) =>
      `- ${concern.id} [${concern.kind}/${concern.calibration}]: ${concern.text}${
        concern.evidence ? ` (${concern.evidence})` : ""
      }\n  raised by ${concern.source}`,
  );
  if (debts.length > 0) {
    lines.push(
      "debt register (cite an id in a task's `concerns:` to own it, close it with `debtClosed`, or leave it with an empty `<id>.yaml`):",
      ...debts.map(debtRegisterLine),
    );
  }
  if (owned.length > 0) {
    lines.push(
      "owned debt (folded into its task; close it with `debtClosed` when done):",
      ...owned.map(
        ({ debt, slug }) => `${debtRegisterLine(debt)} — folded into ${slug}`,
      ),
    );
  }
  if (remainder > 0)
    lines.push(
      `… and ${remainder} more item(s) not listed this turn; later concern turns list them (blocking first, then oldest)`,
    );
  return lines.join("\n");
}

/** Everything a per-slug brief entry needs, read once per PM turn. */
interface BriefFacts {
  records: StepRecord[];
  bySlug: Map<string, TaskFile>;
  head: string;
  /** Amends already spent this iteration, per slug. */
  amends: Map<string, number>;
}

async function briefFacts(
  runtime: KernelRuntime,
  iteration: number,
): Promise<BriefFacts> {
  const tasks = await runtime.store.listTasks();
  const records = await runtime.store.listRecords();
  const bySlug = new Map(tasks.map((task) => [task.slug, task]));
  const head = await integrationHead(runtime);
  return {
    records,
    bySlug,
    head,
    amends: amendsUsed(records, iteration),
  };
}

/**
 * The indented fact lines under one `- slug` brief entry: the cause, this
 * iteration's record paths, the kept branch, spent turns, the amend budget,
 * the cause's default action and the done-when. Shared by the stall and
 * plan-check briefs.
 */
function slugFactLines(
  runtime: KernelRuntime,
  facts: BriefFacts,
  opts: { iteration: number; state: State },
  slug: string,
): string[] {
  const parked = opts.state.tasks[slug];
  const cause: Cause =
    parked?.cause ?? makeCause("unknown", "no recorded cause");
  const paths = facts.records
    .filter(
      (record) =>
        record.slug === slug &&
        record.iteration === opts.iteration &&
        record.endedAt,
    )
    .sort((a, b) => a.seq - b.seq)
    .map((record) => runtime.store.records.dir(record));
  const used = facts.amends.get(slug) ?? 0;
  const bound = runtime.limits.parkAmends ?? DEFAULT_PARK_AMENDS;
  return [
    `  cause: ${formatCause(cause)}`,
    ...(parked?.parkEvidence && formatParkEvidence(parked.parkEvidence)
      ? [`  verdict: ${formatParkEvidence(parked.parkEvidence)}`]
      : []),
    `  records: ${paths.length > 0 ? paths.join(", ") : "none"}`,
    `  branch: ${taskBranchName(runtime, slug)}`,
    `  turns: ${parked?.turns ?? 0} spent`,
    `  amends: ${used} of ${bound} this iteration${used >= bound ? " (amend refused; replace, split, cancel or leave)" : ""}`,
    `  default: ${formatParkDefault(cause, runtime.configs.repo.parkRoutes)}`,
    `  done-when: ${doneWhen(facts.bySlug.get(slug)?.body ?? "") || "(none)"}`,
  ];
}

export function stallLadderNote(
  prompts: PromptLibrary,
  rung: { alias: string; mandate: PmMandate },
  target: TurnTarget,
  failure: string[],
): string {
  return ladderNote(prompts, "stall", rung, target, failure);
}

export function concernsLadderNote(
  prompts: PromptLibrary,
  rung: { alias: string; mandate: PmMandate },
  target: TurnTarget,
  failure: string[],
): string {
  return ladderNote(prompts, "concerns", rung, target, failure);
}
/**
 * One brief entry per checker follow-up: its kind, slug, dead dep, milestone,
 * cited concerns and reason, plus the slug's facts when the task file exists
 * (cause, record paths, kept branch, spent turns, done-when). A cited concern
 * carries its text with the validity ask, so the continued task's brief can
 * carry both. The integration head lets the PM check a base for conflicts
 * before choosing.
 */
export async function planCheckPmBrief(
  runtime: KernelRuntime,
  opts: { iteration: number; state: State; followUps: PlanCheckFollowUp[] },
): Promise<string> {
  const facts = await briefFacts(runtime, opts.iteration);
  const texts = concernTexts(
    await runtime.store.listRecords(),
    new Set(opts.followUps.flatMap((followUp) => followUp.concerns ?? [])),
  );
  const lines: string[] = [];
  for (const followUp of [...opts.followUps].sort((a, b) =>
    a.slug.localeCompare(b.slug),
  )) {
    const dep = followUp.dep ? `, dep ${followUp.dep}` : "";
    const milestone = followUp.milestone
      ? `, milestone ${followUp.milestone}`
      : "";
    const cited = (followUp.concerns ?? []).length
      ? `, concerns ${(followUp.concerns ?? []).join(", ")}`
      : "";
    lines.push(
      `- ${followUp.slug} (${followUp.kind}${dep}${milestone}${cited}): ${followUp.reason}`,
    );
    for (const id of followUp.concerns ?? []) {
      lines.push(
        `  concern ${id}: ${texts.get(id) ?? "(text not in records)"} — carry this text in the brief with the ask: ${FOLD_VALIDITY_ASK}`,
      );
    }
    if (facts.bySlug.has(followUp.slug)) {
      lines.push(...slugFactLines(runtime, facts, opts, followUp.slug));
    }
  }
  lines.push(`integration head: ${facts.head}`);
  return lines.join("\n");
}

export function planCheckLadderNote(
  prompts: PromptLibrary,
  rung: { alias: string; mandate: PmMandate },
  target: TurnTarget,
  failure: string[],
): string {
  return ladderNote(prompts, "plan-check", rung, target, failure);
}
