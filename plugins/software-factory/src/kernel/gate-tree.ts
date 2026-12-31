/**
 * Tree-keyed gate reuse and the one runner callers judge through: completed
 * evidence and logs are shared for the same tree (all repos) and gate
 * definition, while each caller keeps its own policy for accepting a red.
 */

import type { CheckResult } from "../core/checks/types.js";
import {
  gateDefinition,
  gateDefinitionOf,
  stampGateDefinition,
} from "./gate-definition.js";
import {
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
  isStaleGateCheck,
} from "./gate-predicates.js";
import { newGateFailures, runGates } from "./gates.js";
import { markInfraGates } from "./infra-gates.js";
import { resolveGates } from "./infra.js";
import type { JudgeRequest, Judged } from "./judge-tree-types.js";
import type { GateConfig, StepRecord } from "./types.js";

export type { JudgeRequest, Judged } from "./judge-tree-types.js";

/** The per-task cut run record step, tree-keyed like the other gate steps. */
export const CUT_GATES_STEP = "cut-gates";

/** Steps whose record stamps the tree its checks judged. */
const GATE_STEPS: ReadonlySet<string> = new Set([
  "checks",
  "merge-checks",
  "goal-head",
  "baseline",
  CUT_GATES_STEP,
  "tester",
]);

const NO_PREEXISTING: ReadonlySet<string> = new Set();

/** A check that carries a complete verdict on its tree. */
function usableCheck(check: CheckResult): boolean {
  return (
    !isInfraCheck(check) &&
    !isCleanupUnresolved(check) &&
    !isStaleGateCheck(check) &&
    !isIncompleteGateEvidence(check)
  );
}

/** A record whose checks are a finished gate run, not an open or orphaned one. */
function gateRecord(record: StepRecord, tree: string): boolean {
  return (
    record.actor === "script" &&
    GATE_STEPS.has(record.step) &&
    record.tree === tree &&
    record.endedAt !== undefined &&
    record.orphan === undefined &&
    record.skipped !== true &&
    record.checks !== undefined
  );
}

/** Whether a recorded red counts as this caller's green policy accepts it. */
function acceptedGreen(
  check: CheckResult,
  record: StepRecord,
  preexisting: ReadonlySet<string>,
): boolean {
  if (check.ok) return true;
  return (
    record.ok === true && newGateFailures([check], preexisting).length === 0
  );
}

function judgedState(check: CheckResult): Judged["state"] {
  if (isInfraCheck(check) || isCleanupUnresolved(check)) return "infra";
  return check.ok ? "green" : "red";
}

function runIdOf(check: CheckResult): string | undefined {
  const details = check.details;
  if (typeof details !== "object" || details === null) return undefined;
  const value = (details as { runId?: unknown }).runId;
  return typeof value === "string" ? value : undefined;
}

/** A reused check carries the current gate's advisory policy, not the source record's. */
function reusableCheck(check: CheckResult, gate: GateConfig): CheckResult {
  const { advisory: _advisory, ...rest } = check;
  return !check.ok && gate.advisory ? { ...rest, advisory: true } : rest;
}

/**
 * The recorded verdicts `records` already hold for `tree`: the latest
 * complete check per gate whose definition matches. An incomplete, infra,
 * cleanup-unresolved, stale or orphaned run is no verdict and is skipped.
 */
export function judgedGates(
  gates: readonly GateConfig[],
  records: readonly StepRecord[],
  tree: string,
  opts: {
    reuse?: "any" | "green";
    preexisting?: ReadonlySet<string>;
  } = {},
): Judged[] {
  const reuse = opts.reuse ?? "any";
  const preexisting = opts.preexisting ?? NO_PREEXISTING;
  const definitions = new Map(
    gates.map((gate) => [gate.id, gateDefinition(gate)]),
  );
  const byId = new Map(gates.map((gate) => [gate.id, gate]));
  const matched = new Map<string, Judged>();
  for (const record of [...records].sort((a, b) => a.seq - b.seq)) {
    if (!gateRecord(record, tree)) continue;
    for (const check of record.checks ?? []) {
      const gate = byId.get(check.name);
      if (gate === undefined) continue;
      const definition = definitions.get(check.name)!;
      if (gateDefinitionOf(check) !== definition) continue;
      if (!usableCheck(check)) continue;
      matched.set(check.name, {
        tree,
        gate: check.name,
        definition,
        state: judgedState(check),
        checks: [reusableCheck(check, gate)],
        reusedFrom: record,
      });
    }
  }
  return gates.flatMap((gate) => {
    const judged = matched.get(gate.id);
    if (judged === undefined) return [];
    if (
      reuse === "green" &&
      !acceptedGreen(judged.checks[0]!, judged.reusedFrom!, preexisting)
    )
      return [];
    return [judged];
  });
}

/** The checks carried by a judged run, reused and fresh alike. */
export function judgedChecks(judged: readonly Judged[]): CheckResult[] {
  return judged.flatMap((entry) => entry.checks);
}

/** Whether every judged gate came from recorded evidence. */
export function judgedReused(judged: readonly Judged[]): boolean {
  return (
    judged.length > 0 && judged.every((entry) => entry.reusedFrom !== undefined)
  );
}

/** The latest record a fully reused run drew its evidence from. */
export function judgedReusedSource(
  judged: readonly Judged[],
): StepRecord | undefined {
  if (!judgedReused(judged)) return undefined;
  return judged
    .map((entry) => entry.reusedFrom!)
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
}

/** The checks of gates that ran fresh (not reused). */
export function judgedFreshChecks(judged: readonly Judged[]): CheckResult[] {
  return judged
    .filter((entry) => entry.reusedFrom === undefined)
    .flatMap((entry) => entry.checks);
}

function selectedGates(request: JudgeRequest): GateConfig[] {
  const { env } = request;
  const resolved =
    request.gates ??
    resolveGates(
      env.store.goalDir,
      env.configs.repo.gates,
      env.infraHandling?.advisoryGates,
    );
  return resolved.filter(
    (gate) => request.only === undefined || request.only.has(gate.id),
  );
}

async function recordsOf(
  request: JudgeRequest,
): Promise<readonly StepRecord[]> {
  if (request.records !== undefined) return request.records;
  return (await request.env.store.listRecords?.()) ?? [];
}

async function reusedByGate(
  request: JudgeRequest,
  gates: readonly GateConfig[],
  reuse: "any" | "green" | "none",
): Promise<Map<string, Judged>> {
  if (reuse === "none" || request.tree === undefined) return new Map();
  const reused = judgedGates(gates, await recordsOf(request), request.tree, {
    reuse: reuse === "green" ? "green" : "any",
    ...(request.preexisting ? { preexisting: request.preexisting } : {}),
  });
  return new Map(reused.map((entry) => [entry.gate, entry]));
}

async function runMissingGates(
  request: JudgeRequest,
  missing: readonly GateConfig[],
  definitions: ReadonlyMap<string, string>,
): Promise<Map<string, CheckResult>> {
  const fresh = new Map<string, CheckResult>();
  if (missing.length === 0) return fresh;
  const raw = await runGates(request.env, request.cwd, {
    gates: missing,
    ...(request.signal ? { signal: request.signal } : {}),
    ...(request.owner ? { owner: request.owner } : {}),
    ...(request.platform ? { platform: request.platform } : {}),
    ...(request.leasePriority !== undefined
      ? { leasePriority: request.leasePriority }
      : {}),
    ...(request.skips !== undefined ? { skips: request.skips } : {}),
  });
  const byId = new Map(missing.map((gate) => [gate.id, gate]));
  for (const check of raw) {
    const gate = byId.get(check.name);
    if (gate === undefined) continue;
    const mapped = request.mapCheck ? request.mapCheck(gate, check) : check;
    fresh.set(
      check.name,
      stampGateDefinition(mapped, definitions.get(check.name)!),
    );
  }
  markInfraGates([...fresh.values()]);
  return fresh;
}

function verdictFor(
  request: JudgeRequest,
  gate: GateConfig,
  definition: string,
  reused: ReadonlyMap<string, Judged>,
  fresh: ReadonlyMap<string, CheckResult>,
): Judged {
  const heard = reused.get(gate.id);
  if (heard !== undefined) return heard;
  const check = fresh.get(gate.id);
  if (check === undefined) {
    return {
      tree: request.tree ?? "",
      gate: gate.id,
      definition,
      state: "pending",
      checks: [],
    };
  }
  const runId = runIdOf(check);
  return {
    tree: request.tree ?? "",
    gate: gate.id,
    definition,
    state: judgedState(check),
    checks: [check],
    ...(runId !== undefined ? { runId } : {}),
  };
}

/**
 * Judges the requested gates on one tree: shares a complete recorded run for
 * the same tree and gate definition, runs the gates without one through the
 * one execution layer, and returns one verdict per gate. Gates that did not
 * run (an aborted launch) stay `pending`, never a verdict.
 */
export async function judgeTree(request: JudgeRequest): Promise<Judged[]> {
  const gates = selectedGates(request);
  if (gates.length === 0) return [];
  const reuse = request.tree === undefined ? "none" : (request.reuse ?? "any");
  const definitions = new Map(
    gates.map((gate) => [gate.id, gateDefinition(gate)]),
  );
  const reused = await reusedByGate(request, gates, reuse);
  const missing = gates.filter((gate) => !reused.has(gate.id));
  const fresh = await runMissingGates(request, missing, definitions);
  return gates.map((gate) =>
    verdictFor(request, gate, definitions.get(gate.id)!, reused, fresh),
  );
}
