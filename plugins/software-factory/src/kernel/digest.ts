import { createHash } from "node:crypto";
import { currentLaunchId } from "../core/seam-marker.js";
import type { Usage } from "../harness/types.js";
import { artifactSummary } from "./agent/prepared-context.js";
import { runAgentTurn } from "./agent.js";
import { boundaryTarget, type TurnTarget } from "./flow-context.js";
import { postSteer, type Steer, scanInbox } from "./mailbox.js";
import {
  costText,
  DEFAULT_ROLE_BY_STEP,
  roleOf,
  rolesByStep,
} from "./metrics.js";
import { loadPriceTable } from "./openrouter.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { kernelStepOutcomeSchema } from "./outcome-schemas.js";
import {
  aliasEffortLevels,
  compactSpend,
  type PriceTable,
  pricedRecord,
} from "./pricing.js";
import type { KernelRuntime, StepRecord } from "./types.js";

interface RoleRow {
  role: string;
  alias: string;
  turns: number;
  in: number;
  cacheRead: number;
  out: number;
  costUsd: number;
  costKnown: boolean;
  unpricedTurns: number;
}

/** The record's role/alias row, created on first use. */
function roleRow(
  rows: Map<string, RoleRow>,
  rec: StepRecord,
  roleByStep: Record<string, string>,
): RoleRow {
  const role = roleOf(rec, roleByStep);
  const alias = rec.alias ?? "-";
  const key = `${role}\u0000${alias}`;
  const row =
    rows.get(key) ??
    ({
      role,
      alias,
      turns: 0,
      in: 0,
      cacheRead: 0,
      out: 0,
      costUsd: 0,
      costKnown: false,
      unpricedTurns: 0,
    } as RoleRow);
  rows.set(key, row);
  return row;
}

function addRowUsage(row: RoleRow, usage: Usage): void {
  row.in += usage.in;
  row.cacheRead += usage.cacheRead;
  row.out += usage.out;
  if (usage.costUsd !== undefined) {
    row.costUsd += usage.costUsd;
    row.costKnown = true;
  }
}

/** Adds one past agent turn to its role/alias row. */
function addRoleRow(
  rows: Map<string, RoleRow>,
  rec: StepRecord,
  prices: PriceTable,
  priceIds: Record<string, string> | undefined,
  roleByStep: Record<string, string>,
  effortLevels?: readonly string[],
): void {
  const priced = pricedRecord(rec, prices, priceIds, effortLevels);
  const row = roleRow(rows, rec, roleByStep);
  row.turns += 1;
  addRowUsage(row, priced.usage);
  if (!priced.costKnown) row.unpricedTurns += 1;
}

/** The digest's one cut: ended records from iterations before `iteration`. */
function previousRecords(
  records: StepRecord[],
  iteration: number,
): StepRecord[] {
  return records.filter(
    (r) => r.endedAt !== undefined && r.iteration < iteration,
  );
}

/** The transcript pointers, capped at the first twenty. */
function appendTranscripts(lines: string[], records: StepRecord[]): void {
  const transcripts = [
    ...new Set(
      records.map((r) => r.transcript).filter((t): t is string => Boolean(t)),
    ),
  ];
  lines.push("## Transcripts");
  if (transcripts.length === 0) {
    lines.push("- none recorded");
    return;
  }
  for (const transcript of transcripts.slice(0, 20)) {
    lines.push(`- ${transcript}`);
  }
  if (transcripts.length > 20) {
    lines.push(`- … ${transcripts.length - 20} more`);
  }
}

/** The digest's per-role totals, accumulated over past agent turns. */
interface DigestTotals {
  turns: number;
  in: number;
  cacheRead: number;
  out: number;
  costUsd: number;
  costKnown: boolean;
  unpricedTurns: number;
}

/** Groups the prior cut's agent turns by role/alias and counts them. */
function digestRoleRows(
  records: StepRecord[],
  roleByStep: Record<string, string>,
  prices: PriceTable,
  priceIds?: Record<string, string>,
  effortLevels?: readonly string[],
): { rows: Map<string, RoleRow>; turns: number } {
  const rows = new Map<string, RoleRow>();
  let turns = 0;
  for (const rec of records) {
    if (rec.actor === "agent") {
      turns += 1;
      addRoleRow(rows, rec, prices, priceIds, roleByStep, effortLevels);
      continue;
    }
    // A non-agent record's compaction (the abort-path `architect-compact`) is
    // spend on its role's row, not a turn.
    const spend = compactSpend(rec, prices, priceIds, effortLevels);
    if (spend) addRowUsage(roleRow(rows, rec, roleByStep), spend.usage);
  }
  return { rows, turns };
}

/** Sums the per-role rows into the digest's grand totals. */
function digestTotals(rows: Map<string, RoleRow>): DigestTotals {
  const empty: DigestTotals = {
    turns: 0,
    in: 0,
    cacheRead: 0,
    out: 0,
    costUsd: 0,
    costKnown: false,
    unpricedTurns: 0,
  };
  return [...rows.values()].reduce<DigestTotals>(
    (sum, row) => ({
      turns: sum.turns + row.turns,
      in: sum.in + row.in,
      cacheRead: sum.cacheRead + row.cacheRead,
      out: sum.out + row.out,
      costUsd: sum.costUsd + row.costUsd,
      costKnown: sum.costKnown || row.costKnown,
      unpricedTurns: sum.unpricedTurns + row.unpricedTurns,
    }),
    empty,
  );
}

/** The digest's markdown cost/turn table, one row per role/alias. */
function renderRoleTable(rows: Map<string, RoleRow>): string[] {
  const lines = [
    "## Cost and turns by role",
    "| role | alias | turns | input | cached | output | cost |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const row of [...rows.values()].sort(
    (a, b) => a.role.localeCompare(b.role) || a.alias.localeCompare(b.alias),
  )) {
    lines.push(
      `| ${row.role} | ${row.alias} | ${row.turns} | ${row.in} | ${row.cacheRead} | ${row.out} | ${costText(
        row.costKnown ? row.costUsd : undefined,
        row.unpricedTurns,
      )} |`,
    );
  }
  if (rows.size === 0) lines.push("| (none) | | | | | | |");
  return lines;
}

/** The digest's markdown totals block. */
function renderDigestTotals(
  turns: number,
  rows: Map<string, RoleRow>,
  totals: DigestTotals,
): string[] {
  return [
    "",
    "## Totals",
    `- turns: ${turns}`,
    `- input: ${totals.in}; cached: ${totals.cacheRead}; output: ${totals.out}`,
    `- cost: ${
      rows.size === 0
        ? "not reported by the harness"
        : costText(
            totals.costKnown ? totals.costUsd : undefined,
            totals.unpricedTurns,
          )
    }`,
    "",
  ];
}

/**
 * The script half of the digest: cost and turns by role, straight from the
 * ended prior-iteration cut. No model is asked to add numbers it can only
 * approximate.
 */
function renderDigestFacts(
  records: StepRecord[],
  iteration: number,
  roleByStep: Record<string, string>,
  prices: PriceTable,
  priceIds?: Record<string, string>,
  effortLevels?: readonly string[],
): string {
  const { rows, turns } = digestRoleRows(
    records,
    roleByStep,
    prices,
    priceIds,
    effortLevels,
  );
  const lines = [
    `# Digest — previous launch (before iteration ${iteration})`,
    "",
    `launch: previous-launch-before-${iteration}`,
    `records: ${records.length}`,
    `scope: ended records before iteration ${iteration}`,
    "",
    ...renderRoleTable(rows),
    ...renderDigestTotals(turns, rows, digestTotals(rows)),
  ];
  appendTranscripts(lines, records);
  lines.push(
    "",
    "<!-- The scout appends loops, failures and interventions from these sources. -->",
  );
  return lines.join("\n") + "\n";
}

/**
 * First boundary of a launch with a previous launch on disk: write the derived
 * cost/turn table from the ended prior-iteration cut, then let one cheap scout
 * add loops, failures and interventions from the records and transcripts by
 * path. A failed scout leaves the derived digest in place; the next architect
 * still gets facts.
 */
export async function writeLaunchDigest(
  runtime: KernelRuntime,
  iteration: number,
  records: StepRecord[],
): Promise<string | null> {
  const previous = previousRecords(records, iteration);
  if (previous.length === 0) return null;

  // The scout is observability: a runtime without the digest alias (a test
  // fixture, or a hand-built runtime) keeps the derived table as the whole
  // digest instead of failing the launch.
  let scoutTarget: TurnTarget | undefined;
  try {
    scoutTarget = boundaryTarget(runtime, "digest");
  } catch {
    scoutTarget = undefined;
  }
  const rel = runtime.store.iterations.rel(iteration, "digest.md");
  const digestPath = runtime.store.iterations.path(iteration, "digest.md");
  await runtime.store.iterations.write(
    iteration,
    "digest.md",
    renderDigestFacts(
      previous,
      iteration,
      {
        ...DEFAULT_ROLE_BY_STEP,
        ...rolesByStep(runtime.configs.process.flows),
      },
      await loadPriceTable(runtime.priceSource),
      runtime.configs.run.priceIds,
      aliasEffortLevels(runtime.configs.run),
    ),
  );

  if (scoutTarget) {
    try {
      await runAgentTurn(runtime, {
        target: scoutTarget,
        cwd: runtime.paths.goalCheckout,
        meta: { iteration, step: "digest", round: 1 },
        vars: {
          launch_id: `previous-launch-before-${iteration}`,
          goal_dir: runtime.store.pathOf({ area: "goal" }),
          records_dir: runtime.store.pathOf({ area: "records" }),
          transcripts_dir: runtime.paths.sessionsDir,
          digest_out_path: digestPath,
        },
        expectation: KERNEL_TURN_STEPS.digest,
        outcomeSchema: kernelStepOutcomeSchema("digest"),
      });
    } catch {
      // The scout is an enhancement; the derived table already answers the facts.
    }
  }
  return rel;
}

/**
 * A repair resume has no architect turn, so its digest reaches the PM as a
 * steer instead: the PM routes the evidence (a repair task, a spike, the
 * architect) and dispatch proceeds. A clean resume runs no digest and posts
 * none. `repair.broken` lists what the PM must still make readable. The id
 * carries the content hash, so a relaunch of the same iteration with unchanged
 * evidence and nothing broken is not delivered twice, while a broken artifact
 * is delivered to every launch and repair turn regardless of rendered text.
 * Null when the digest is missing or the identical steer was already handled.
 */
export async function postDigestSteer(
  runtime: KernelRuntime,
  iteration: number,
  digestRel: string,
  repair: { broken: readonly string[]; turn: number; turns: number },
): Promise<Steer | null> {
  const digest = await runtime.store.iterations.read(iteration, "digest.md");
  if (digest === null) return null;
  const prompts = runtime.prompts.child({
    iteration: String(iteration),
    digest_path: runtime.store.pathOf({ area: "goal", rel: digestRel }),
    digest_summary: artifactSummary(digest),
    broken_artifacts: repair.broken.map((line) => `- ${line}`).join("\n"),
    repair_turn: String(repair.turn),
    repair_turns: String(repair.turns),
  });
  const text = [
    prompts.render("digest-steer").trim(),
    ...(repair.broken.length > 0
      ? [prompts.render("digest-steer-repair").trim()]
      : []),
  ].join("\n\n");
  // The steer names the digest by path, so the hash covers its body too.
  const content = `${text}\n${digest.trim()}`;
  const evidence =
    repair.broken.length > 0
      ? `${currentLaunchId()}\n${repair.turn}\n${content}`
      : content;
  const hash = createHash("sha256").update(evidence).digest("hex").slice(0, 8);
  const id = `digest-${iteration}-${hash}`;
  if ((await scanInbox(runtime.store)).some((steer) => steer.id === id))
    return null;
  const posted = await postSteer(runtime.store, id, text);
  return (
    (await scanInbox(runtime.store)).find(
      (steer) => steer.relPath === posted,
    ) ?? null
  );
}
