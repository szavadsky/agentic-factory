/** The briefs a stall, concern or plan-check PM turn judges from. */
import { formatCause, makeCause } from "../cause.js";
import { DEFAULT_PARK_AMENDS } from "../config.js";
import type { ForwardedConcern } from "../context-pack/types.js";
import { debtRegisterLine } from "../context-pack.js";
import type { OpenDebt } from "../derive.js";
import { formatParkDefault, formatParkEvidence } from "../park-route.js";
import { doneWhen } from "../task-material.js";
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
import { amendsUsed } from "./validation.js";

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
