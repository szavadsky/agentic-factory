/**
 * The steered half of the hierarchy: the architect's live session hosts one
 * named subarchitect per epic, and the script steers this iteration's consult
 * over IRC. Prepared before the architect turn because the prompt must name the
 * children, and collected after it closes because a child's outcome is a real
 * epic consult.
 */
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { LiveAgents, SessionRef, SubagentInfo } from "../harness/types.js";
import { missingPlanFinding, snapshotPlan } from "./architect-session.js";
import { writeEpicPack } from "./boundary-consult.js";
import {
  epicJobDone,
  epicTurnKind,
  parseRegister,
} from "./boundary-context.js";
import type {
  ConsultFailure,
  EpicConsult,
  SteeredConsult,
  SteeredHosting,
} from "./boundary-types.js";
import { makeCause } from "./cause.js";
import { compactSession, subarchitectTarget } from "./flow-context.js";
import type { Steer } from "./mailbox.js";
import {
  KERNEL_TURN_STEPS,
  OutcomeInvalidError,
  readDeliveredOutcome,
  validateExpectation,
} from "./outcome.js";
import { type PlanFile, resolvePlan } from "./plan-file.js";
import { scriptMeta } from "./record.js";
import type { EpicRow } from "./register.js";
import type { KernelRuntime, State, StepRecord, TaskFile } from "./types.js";

/** The agent id every steered subarchitect is launched under. */
const SUBARCHITECT_AGENT = "subarchitect";

/** The name the architect and the script address one epic's child by. */
function subarchitectName(epic: string): string {
  return `epic-${epic.replace(/[^a-zA-Z0-9_-]+/g, "-")}`;
}

/** Steers each expected child once, retrying until the registry admits it or the turn closes. */
async function monitorSteers(
  agents: LiveAgents,
  consults: readonly SteeredConsult[],
  cancelled: () => boolean,
): Promise<string[]> {
  const pending = new Map(consults.map((consult) => [consult.name, consult]));
  const failures: string[] = [];
  const note = (line: string) => {
    if (failures.length < 20) failures.push(line);
  };
  while (pending.size > 0 && !cancelled()) {
    let listed: SubagentInfo[];
    try {
      listed = await agents.list();
    } catch (error) {
      note(`list: ${(error as Error).message}`);
      await sleep(250);
      continue;
    }
    for (const child of listed) {
      const consult = pending.get(child.id);
      if (!consult) continue;
      consult.child = child;
      try {
        await agents.steer(child.id, consult.prompt);
        pending.delete(child.id);
      } catch (error) {
        // The child exists but is not admitted yet; the next poll retries.
        note(`steer ${child.id}: ${(error as Error).message}`);
      }
    }
    if (pending.size > 0) await sleep(250);
  }
  for (const consult of pending.values()) {
    note(`no live child ${consult.name}`);
  }
  return failures.slice(-5);
}

/** The inputs of one steered-hosting preparation. */
interface SteeredHostingOpts {
  iteration: number;
  turn: string;
  goalPlanFile: PlanFile;
  /** The shared plan text the epic packs render their debts from. */
  planText: string;
  digestPath?: string;
  tasks: readonly TaskFile[];
  state: State;
  records: readonly StepRecord[];
  /** Pending steers per epic: a child sees only its own epic's. */
  steers: ReadonlyMap<string, readonly Steer[]>;
}

/** Active subarchitect epics with no closed job yet, first consult included. */
function steeredRows(opts: SteeredHostingOpts): EpicRow[] | undefined {
  if (!fs.existsSync(opts.goalPlanFile.path)) return undefined;
  let register: { epics: EpicRow[] };
  try {
    register = parseRegister(opts.goalPlanFile, 2, opts.tasks, opts.state);
  } catch {
    return undefined;
  }
  const rows = register.epics.filter(
    (row) =>
      row.closed === undefined &&
      row.architect === "subarchitect" &&
      !epicJobDone(opts.state, row.epic),
  );
  return rows.length > 0 ? rows : undefined;
}

/** Builds one epic child's consult, prompt and snapshot before hosting. */
async function steeredConsult(
  runtime: KernelRuntime,
  opts: SteeredHostingOpts,
  target: ReturnType<typeof subarchitectTarget>,
  outcomeDir: string,
  epic: string,
): Promise<SteeredConsult> {
  const plan = resolvePlan(runtime.store.goalDir, { kind: "epic", epic });
  const turn = epicTurnKind(opts.records, epic, opts.turn === "relaunch");
  const outcomePath = path.join(outcomeDir, `i${opts.iteration}-${epic}.yaml`);
  fs.rmSync(outcomePath, { force: true });
  // A live child reads its own epic's pack, not the top pack: the steer that
  // is this epic's must not travel through the goal's context.
  const packRel = await writeEpicPack(runtime, {
    iteration: opts.iteration,
    epic,
    goalPlanFile: opts.goalPlanFile,
    records: opts.records,
    turn,
    pass: "direction",
    tasks: opts.tasks,
    state: opts.state,
    planText: opts.planText,
    steers: opts.steers.get(epic) ?? [],
    ...(opts.digestPath ? { digestPath: opts.digestPath } : {}),
  });
  const prompt = runtime.prompts.render(target.prompt, {
    turn,
    pass: "direction",
    iteration: String(opts.iteration),
    epic,
    intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    plan_path: plan.path,
    parent_plan_path: opts.goalPlanFile.path,
    checkout: runtime.paths.goalCheckout,
    pack_path: runtime.store.pathOf({ area: "goal", rel: packRel }),
    digest_path: opts.digestPath ?? "",
    outcome_path: outcomePath,
  });
  return {
    epic,
    plan,
    planBefore: snapshotPlan(plan.path),
    name: subarchitectName(epic),
    outcomePath,
    prompt,
    promptBytes: Buffer.byteLength(prompt, "utf8"),
  };
}

/** The architect prompt block naming every hosted subarchitect. */
function steeredHostingBlock(
  runtime: KernelRuntime,
  consults: readonly SteeredConsult[],
): string {
  return `${runtime.prompts.render("architect-subarchitects", {
    subarchitects: consults
      .map(
        (consult) =>
          `- epic \`${consult.epic}\` — agent \`${SUBARCHITECT_AGENT}\`, name \`${consult.name}\``,
      )
      .join("\n"),
    // This block exists only on the steered path; the template's omp text is
    // the steer variant, never a guess about a harness that cannot steer.
    subagents: "steer",
  })}\n`;
}

/**
 * Prepares the steered consults for every active epic, whether its first
 * consult is due or it has one behind it. A malformed register is left to the
 * post-turn parse, which turns it into a finding; no child is launched for
 * epics whose job is already done.
 */
export async function steeredHosting(
  runtime: KernelRuntime,
  opts: SteeredHostingOpts,
): Promise<SteeredHosting | undefined> {
  const rows = steeredRows(opts);
  if (!rows) return undefined;
  const target = subarchitectTarget(runtime);
  const outcomeDir = path.join(runtime.paths.sessionsDir, "subarchitect");
  fs.mkdirSync(outcomeDir, { recursive: true });
  const consults = await Promise.all(
    rows.map((row) =>
      steeredConsult(runtime, opts, target, outcomeDir, row.epic),
    ),
  );
  let cancelled = false;
  let running: Promise<string[]> | undefined;
  return {
    consults,
    agents: [
      {
        name: SUBARCHITECT_AGENT,
        markdown: runtime.prompts.render("subarchitect-agent", {
          subagents: "steer",
        }),
      },
    ],
    block: steeredHostingBlock(runtime, consults),
    start(agents) {
      // One monitor per hosting: a repair turn reuses the same live process,
      // and a second monitor would steer the same child twice.
      if (running !== undefined) return;
      running = monitorSteers(agents, consults, () => cancelled);
    },
    async stop() {
      if (running === undefined) {
        return [`no live handle for ${consults.length} subarchitect(s)`];
      }
      // The owning process has closed, but a child admitted just before the
      // close still gets its steer: give the monitor a few poll intervals,
      // then cancel and report whatever it could not reach.
      const early = await Promise.race([
        running,
        sleep(5_000).then(() => undefined),
      ]);
      if (early !== undefined) return early;
      cancelled = true;
      return await running;
    },
  };
}

/** The child transcript next to the parent's, for a child that finished between polls. */
function parentChildFile(
  transcript: string | undefined,
  name: string,
): string | undefined {
  if (!transcript) return undefined;
  const file = path.join(path.dirname(transcript), `${name}.jsonl`);
  return fs.existsSync(file) ? file : undefined;
}

/**
 * Reads what the steered children delivered. A child that wrote no valid
 * outcome is not recorded: the written-report consult then runs for that epic,
 * so a silent child never makes an epic look planned. A `continue` with an
 * unchanged epic plan fails the iteration exactly as the report consult does.
 */
type ConsultReading =
  | { kind: "skip" }
  | { kind: "failure"; failure: ConsultFailure }
  | { kind: "record" };

/** The outcome a child wrote, or null when it is missing or invalid. */
function readConsultSource(
  outcomePath: string,
): ReturnType<typeof readDeliveredOutcome> {
  try {
    return readDeliveredOutcome(outcomePath, "");
  } catch (error) {
    if (!(error instanceof OutcomeInvalidError)) throw error;
    return null;
  }
}

/** Whether one child's outcome records, skips, or fails the iteration. */
async function readConsult(
  runtime: KernelRuntime,
  consult: SteeredHosting["consults"][number],
  source: NonNullable<ReturnType<typeof readConsultSource>>,
): Promise<ConsultReading> {
  // A closure cites an id ingest assigned to an earlier record, so the check
  // needs the record tree; a child's invalid outcome falls back to the report
  // turn, which can repair it in-session.
  const debtRecords = source.outcome.debtClosed?.length
    ? await runtime.store.listRecords()
    : undefined;
  const findings = validateExpectation(
    source.outcome,
    KERNEL_TURN_STEPS.subarchitect,
    debtRecords ? { records: debtRecords } : {},
  );
  if (findings.length > 0) return { kind: "skip" };
  if (source.outcome.decision === "continue") {
    const finding = missingPlanFinding(
      consult.plan.path,
      source.outcome.decision,
      consult.planBefore,
      "subarchitect",
    );
    if (finding) {
      return {
        kind: "failure",
        failure: { cause: `${consult.epic}: ${finding}` },
      };
    }
  }
  return { kind: "record" };
}

/** The child's own transcript, compacted before the next launch revives it. */
async function childSession(
  runtime: KernelRuntime,
  opts: { parent?: SessionRef },
  target: ReturnType<typeof subarchitectTarget>,
  childFile: string | undefined,
): Promise<SessionRef | undefined> {
  if (!childFile) return undefined;
  const ref: SessionRef = {
    harness: target.harness.id,
    id: childFile,
    cwd: runtime.paths.goalCheckout,
    model: opts.parent?.model ?? target.model,
    lastRequestStartedAt: new Date().toISOString(),
    retentionTier:
      opts.parent?.retentionTier ?? runtime.configs.run.sessions.retention,
    dir: path.dirname(childFile),
    compacted: false,
  };
  const compacted = await compactSession(runtime, ref);
  return compacted?.session ?? ref;
}

/** Records one delivered child outcome and marks its epic delivered. */
async function recordConsult(
  runtime: KernelRuntime,
  consult: SteeredHosting["consults"][number],
  source: NonNullable<ReturnType<typeof readConsultSource>>,
  opts: { iteration: number; parent?: SessionRef; transcript?: string },
  target: ReturnType<typeof subarchitectTarget>,
  delivered: Map<string, EpicConsult>,
): Promise<void> {
  const childFile =
    consult.child?.sessionFile ??
    parentChildFile(opts.transcript, consult.name);
  const session = await childSession(runtime, opts, target, childFile);
  await runtime.store.appendRecord(
    {
      iteration: opts.iteration,
      step: "subarchitect",
      round: 1,
      actor: "agent",
      architect: consult.epic,
      alias: target.alias,
      model: opts.parent?.model ?? target.model,
    },
    {
      stop: { kind: "done" },
      outcome: source.outcome,
      ...(session ? { session } : {}),
      ...(childFile ? { transcript: childFile } : {}),
      promptBytes: consult.promptBytes,
    },
  );
  delivered.set(consult.epic, {
    epic: consult.epic,
    plan: consult.plan,
    changed: snapshotPlan(consult.plan.path) !== consult.planBefore,
    outcome: source.outcome,
  });
}

export async function collectSteered(
  runtime: KernelRuntime,
  hosting: SteeredHosting,
  opts: { iteration: number; parent?: SessionRef; transcript?: string },
): Promise<{ delivered: Map<string, EpicConsult>; failure?: ConsultFailure }> {
  const delivered = new Map<string, EpicConsult>();
  const target = subarchitectTarget(runtime);
  for (const consult of hosting.consults) {
    const source = readConsultSource(consult.outcomePath);
    if (!source) {
      fs.rmSync(consult.outcomePath, { force: true });
      continue;
    }
    const reading = await readConsult(runtime, consult, source);
    if (reading.kind === "skip") {
      fs.rmSync(consult.outcomePath, { force: true });
      continue;
    }
    if (reading.kind === "failure")
      return { delivered, failure: reading.failure };
    await recordConsult(runtime, consult, source, opts, target, delivered);
    fs.rmSync(consult.outcomePath, { force: true });
  }
  return { delivered };
}

/** Reports a steer failure as a script record, the shape the launch digests. */
export async function recordSteerFailures(
  runtime: KernelRuntime,
  iteration: number,
  failures: string[],
): Promise<void> {
  if (failures.length === 0) return;
  await runtime.store.appendRecord(
    scriptMeta(iteration, "subarchitect-steer"),
    {
      ok: false,
      cause: makeCause(
        "steer",
        `steered subarchitect(s) not reached: ${failures.join("; ")}`,
      ),
    },
  );
}
