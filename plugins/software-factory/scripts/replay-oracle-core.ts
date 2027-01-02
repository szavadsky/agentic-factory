import { attributeDifferences } from "./replay-routing.js";
import type { Departure } from "./replay-flow-types.js";
import { compareTaskFlow } from "./replay-task-flow.js";
/**
 * Temporary replay oracle core for the task-leg cutover: replays histories
 * through a reducer and `next()`, capturing position, pending signal, counts,
 * effects and next action, and verifies restart equivalence after every record.
 */

import yaml from "yaml";
import { loadProcessConfig, packageRoot } from "../src/kernel/config.js";
import { derive } from "../src/kernel/derive.js";
import { next } from "../src/kernel/next.js";
import type {
  Action,
  FlowDefinition,
  State,
  StepLaunches,
  StepRecord,
  TaskFile,
} from "../src/kernel/types.js";
import type {
  ReplayDiffCategory,
  ReplayDifference,
  ReplayHistory,
  ReplayOptions,
  ReplayRecordMeta,
  ReplayReducer,
  ReplayResult,
  ReplaySnapshot,
  ReplayTaskSnapshot,
} from "./replay-oracle-types.js";

let shippedFlowsCache: Record<string, FlowDefinition> | undefined;

/** The shipped package process flows, the fallback when a history names none. */
export function shippedReplayFlows(): Record<string, FlowDefinition> {
  if (shippedFlowsCache === undefined) {
    shippedFlowsCache = loadProcessConfig(packageRoot).flows;
  }
  return shippedFlowsCache;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertRecordList(raw: unknown, label: string): StepRecord[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${label} must be an array of records`);
  }
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isPlainObject(entry)) {
      throw new Error(`${label}[${i}] must be an object`);
    }
    if (typeof entry.seq !== "number" || !Number.isFinite(entry.seq)) {
      throw new Error(`${label}[${i}] is missing numeric seq`);
    }
    if (typeof entry.step !== "string" || entry.step.length === 0) {
      throw new Error(`${label}[${i}] is missing string step`);
    }
  }
  return raw as StepRecord[];
}

/** Parses stdout/file output of `factory records` (JSON or YAML). */
export function parseRecordsOutput(text: string): StepRecord[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new Error("records input is empty");
  }
  let parsed: unknown;
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `failed to parse records JSON: ${(err as Error).message}`,
      );
    }
  } else {
    try {
      parsed = yaml.parse(trimmed);
    } catch (err) {
      throw new Error(
        `failed to parse records YAML: ${(err as Error).message}`,
      );
    }
  }
  return assertRecordList(parsed, "records");
}

/** Parses a committed synthetic replay history fixture (JSON or YAML). */
export function parseReplayHistory(
  text: string,
  source: string,
): ReplayHistory {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new Error(`replay history ${source} is empty`);
  }
  let parsed: unknown;
  try {
    parsed =
      trimmed.startsWith("{") || trimmed.startsWith("[")
        ? JSON.parse(trimmed)
        : yaml.parse(trimmed);
  } catch (err) {
    throw new Error(
      `failed to parse replay history ${source}: ${(err as Error).message}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`replay history ${source} must be an object`);
  }
  if (typeof parsed.name !== "string" || parsed.name.length === 0) {
    throw new Error(`replay history ${source} is missing string name`);
  }
  if (!Array.isArray(parsed.tasks)) {
    throw new Error(`replay history ${source} is missing tasks array`);
  }
  const records = assertRecordList(parsed.records, `${source}.records`);
  return {
    name: parsed.name,
    description:
      typeof parsed.description === "string" ? parsed.description : "",
    tasks: parsed.tasks as TaskFile[],
    ...(isPlainObject(parsed.flows)
      ? { flows: parsed.flows as Record<string, FlowDefinition> }
      : {}),
    records,
  };
}

/** Builds stand-in tasks for every slug in records when no task files are supplied. */
export function synthesizeTasksFromRecords(
  records: readonly StepRecord[],
): TaskFile[] {
  const slugs = new Set<string>();
  for (const rec of records) {
    if (rec.slug) slugs.add(rec.slug);
  }
  return [...slugs].sort().map((slug) => ({
    slug,
    title: slug,
    kind: "development",
    flow: "implement-review",
    deps: [],
    relatedIntentSlugs: [],
    revision: 0,
    source: "synthesized from records",
    body: "",
  }));
}

function sortedLaunches(
  launches: Record<string, StepLaunches>,
): Record<string, StepLaunches> {
  const out: Record<string, StepLaunches> = {};
  for (const step of Object.keys(launches).sort()) {
    const counts = launches[step]!;
    out[step] = {
      glitches: counts.glitches,
      changeRequests: counts.changeRequests,
      failures: counts.failures,
    };
  }
  return out;
}

function actionForSlug(
  actions: readonly Action[],
  slug: string,
): Action | null {
  for (const action of actions) {
    if ("slug" in action && action.slug === slug) return cloneJson(action);
  }
  return null;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function sameCanonicalJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

/** Captures the full comparable state view after one record. */
export function snapshotState(
  state: State,
  flows: Record<string, FlowDefinition>,
  meta: ReplayRecordMeta,
): ReplaySnapshot {
  const actions = cloneJson(
    next(state, { flows, iterations: 1, planCheckRounds: 0 }, new Set()),
  );
  const tasks: Record<string, ReplayTaskSnapshot> = {};
  for (const slug of Object.keys(state.tasks).sort()) {
    const task = state.tasks[slug]!;
    tasks[slug] = {
      position: {
        status: task.status,
        phase: task.phase,
        round: task.round,
        gateFix: task.gateFix === true,
        gateLastCall: task.gateLastCall === true,
        syncRetry: task.syncRetry === true,
      },
      pending: {
        pendingSignal: task.pendingSignal
          ? cloneJson(task.pendingSignal)
          : null,
        park: task.park ? cloneJson(task.park) : null,
        verdictEdit: task.verdictEdit ? cloneJson(task.verdictEdit) : null,
      },
      counts: {
        turns: task.turns,
        settlerCalls: task.settlerCalls ?? 0,
        launches: sortedLaunches(task.launches),
      },
      effects: {
        commit: task.commit ?? null,
        cause: task.cause ? cloneJson(task.cause) : null,
        verdict: task.verdict ?? null,
        parkEvidence: task.parkEvidence ? cloneJson(task.parkEvidence) : null,
        supersededBy: task.supersededBy ?? null,
      },
      nextAction: actionForSlug(actions, slug),
    };
  }
  const cicd = state.cicdConcern;
  return {
    ...meta,
    goal: state.goal,
    iteration: state.iteration,
    terminal: state.terminal,
    interrupted: state.interrupted,
    cicdConcern: cicd
      ? {
          slug: cicd.slug,
          concernSeq: cicd.concernSeq,
          kind: cicd.kind,
          blocking: cicd.blocking !== false,
          pipelineOutcome: cicd.pipelineOutcome ?? null,
          repairSlug: cicd.repairSlug ?? null,
        }
      : null,
    tasks,
    actions,
  };
}

function pushDiff(
  out: ReplayDifference[],
  meta: ReplayRecordMeta,
  category: ReplayDiffCategory,
  path: string,
  baseline: unknown,
  candidate: unknown,
  slug?: string,
): void {
  if (baseline === candidate || sameCanonicalJson(baseline, candidate)) return;
  out.push({
    index: meta.index,
    seq: meta.seq,
    step: meta.step,
    ...(slug !== undefined ? { slug } : {}),
    category,
    path,
    baseline,
    candidate,
  });
}

function diffTaskSection(
  out: ReplayDifference[],
  meta: ReplayRecordMeta,
  slug: string,
  category: ReplayDiffCategory,
  section: string,
  baseObj: Record<string, unknown>,
  candObj: Record<string, unknown>,
): void {
  const keys = new Set([...Object.keys(baseObj), ...Object.keys(candObj)]);
  for (const key of [...keys].sort()) {
    pushDiff(
      out,
      meta,
      category,
      `tasks.${slug}.${section}.${key}`,
      baseObj[key] ?? null,
      candObj[key] ?? null,
      slug,
    );
  }
}

/**
 * Compares two snapshots across goal, actions, position, pending decisions,
 * counts and effects. Reports every difference without stopping at the first.
 */
export function diffSnapshots(
  baseline: ReplaySnapshot,
  candidate: ReplaySnapshot,
  opts: { categoryOverride?: ReplayDiffCategory } = {},
): ReplayDifference[] {
  const out: ReplayDifference[] = [];
  const meta: ReplayRecordMeta = baseline;
  const cat = (normal: ReplayDiffCategory): ReplayDiffCategory =>
    opts.categoryOverride ?? normal;

  for (const field of [
    "goal",
    "iteration",
    "terminal",
    "interrupted",
    "cicdConcern",
  ] as const) {
    pushDiff(out, meta, cat("goal"), field, baseline[field], candidate[field]);
  }
  pushDiff(
    out,
    meta,
    cat("next-action"),
    "actions",
    baseline.actions,
    candidate.actions,
  );

  const slugs = new Set([
    ...Object.keys(baseline.tasks),
    ...Object.keys(candidate.tasks),
  ]);
  for (const slug of [...slugs].sort()) {
    const baseTask = baseline.tasks[slug];
    const candTask = candidate.tasks[slug];
    if (!baseTask || !candTask) {
      pushDiff(
        out,
        meta,
        cat("position"),
        `tasks.${slug}`,
        baseTask ?? null,
        candTask ?? null,
        slug,
      );
      continue;
    }
    diffTaskSection(
      out,
      meta,
      slug,
      cat("position"),
      "position",
      baseTask.position as unknown as Record<string, unknown>,
      candTask.position as unknown as Record<string, unknown>,
    );
    diffTaskSection(
      out,
      meta,
      slug,
      cat("pending"),
      "pending",
      baseTask.pending as unknown as Record<string, unknown>,
      candTask.pending as unknown as Record<string, unknown>,
    );
    diffTaskSection(
      out,
      meta,
      slug,
      cat("counts"),
      "counts",
      baseTask.counts as unknown as Record<string, unknown>,
      candTask.counts as unknown as Record<string, unknown>,
    );
    diffTaskSection(
      out,
      meta,
      slug,
      cat("effects"),
      "effects",
      baseTask.effects as unknown as Record<string, unknown>,
      candTask.effects as unknown as Record<string, unknown>,
    );
    pushDiff(
      out,
      meta,
      cat("next-action"),
      `tasks.${slug}.nextAction`,
      baseTask.nextAction,
      candTask.nextAction,
      slug,
    );
  }
  return out;
}

/**
 * Replays `records` prefix by prefix through `baseline` (default: `derive`).
 * After every record, verifies restart equivalence by replaying a freshly
 * serialized copy of the prefix, and records
 * every difference between baseline and candidate plus candidate restarts.
 */
export function replayHistory(
  tasks: TaskFile[],
  records: readonly StepRecord[],
  opts: ReplayOptions = {},
): ReplayResult {
  if (!records.length) throw new Error("no records to replay");
  // Restart verification re-derives every prefix. Bound the total record visits.
  if (records.length > 2048)
    throw new Error("replay exceeds 2048 records; select a shorter history");
  const flows = opts.flows ?? shippedReplayFlows();
  const baseline = opts.baseline ?? derive;
  const candidate = opts.candidate ?? compareTaskFlow;
  const checkRestart = opts.checkRestart !== false;
  const snapshots: ReplaySnapshot[] = [];
  const restartDiffs: ReplayDifference[] = [];
  const comparisonDiffs: ReplayDifference[] = [];
  // The built-in reducers are pure: a restart reads one serialized copy.
  const restarted = cloneJson({ tasks, records, flows });
  const matchedAt = new Map<string, number>();
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    const meta: ReplayRecordMeta = {
      index: i,
      seq: rec.seq,
      step: rec.step,
      actor: rec.actor,
      slug: rec.slug ?? null,
      round: rec.round,
      ended: rec.endedAt !== undefined,
    };
    const prefix = records.slice(0, i + 1);
    const snapshot = (
      reduce: ReplayReducer,
      restart = false,
      departures?: Map<string, readonly Departure[]>,
    ) => {
      const inputs =
        reduce === derive || reduce === compareTaskFlow
          ? restart
            ? restarted
            : { tasks, flows, records: prefix }
          : cloneJson({ tasks, flows, records: prefix });
      return snapshotState(
        reduce(
          inputs.tasks,
          inputs.records.slice(0, i + 1),
          inputs.flows,
          opts.gateCatalog,
          departures,
        ),
        flows,
        meta,
      );
    };
    const baseSnap = snapshot(baseline);
    snapshots.push(baseSnap);
    const departures = new Map<string, readonly Departure[]>();
    const candSnap = snapshot(candidate, false, departures);
    const changes = diffSnapshots(baseSnap, candSnap);
    if (baseline === derive && candidate === compareTaskFlow)
      attributeDifferences(changes, departures, matchedAt, tasks, rec.seq);
    comparisonDiffs.push(...changes);
    if (checkRestart) {
      for (const [before, reduce] of [
        [baseSnap, baseline],
        [candSnap, candidate],
      ] as const) {
        restartDiffs.push(
          ...diffSnapshots(before, snapshot(reduce, true), {
            categoryOverride: "restart",
          }),
        );
      }
    }
  }

  return {
    snapshots,
    restartDiffs,
    comparisonDiffs,
    ok: restartDiffs.length === 0 && comparisonDiffs.length === 0,
  };
}
