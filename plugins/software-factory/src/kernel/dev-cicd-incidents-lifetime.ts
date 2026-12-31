/**
 * Incident lifetime closures: a landed task citing an escalation record's
 * concern, or a settled green on the incident's target gate, addresses an
 * incident so a later raise is a recurrence rather than a repeat.
 */

import type { CheckResult } from "../core/checks/types.js";
import { recordedConcernId } from "../core/concerns.js";
import {
  concernIdentitiesForRecord,
  resolveConcernRef,
} from "./concern-identities.js";
import type { DevCicdGateCatalog } from "./dev-cicd-types.js";
import type { Incident } from "./dev-cicd-incidents-types.js";
import { isCleanupUnresolved } from "./gate-predicates.js";
import {
  gateNamedInText,
  resolveDevCicdGateName,
} from "./gate-identity-ledger-identities.js";
import type { StepRecord, TaskFile } from "./types.js";

/**
 * Canonical concern identities recorded on an escalation record's outcome:
 * the explicit link a landed task's concerns/fixes cite to end the
 * escalation-owned incident.
 */
export function escalationConcernIds(
  rec: StepRecord,
  aliases: ReadonlyMap<string, readonly string[]>,
): string[] {
  const ids = new Set<string>();
  for (const concern of rec.outcome?.concerns ?? []) {
    for (const id of concernIdentitiesForRecord(rec, concern)) ids.add(id);
    const ref = concern.id ?? recordedConcernId(concern);
    for (const id of resolveConcernRef(aliases, ref)) ids.add(id);
  }
  return [...ids];
}

/** Whether a landed task cites one of `ids` through resolved concerns/fixes. */
export function taskLinksConcernIds(
  task: Pick<TaskFile, "concerns" | "fixes"> | undefined,
  aliases: ReadonlyMap<string, readonly string[]>,
  ids: readonly string[],
): boolean {
  if (task === undefined || ids.length === 0) return false;
  const linked = new Set(ids);
  return [...(task.concerns ?? []), ...(task.fixes ?? [])].some((ref) =>
    resolveConcernRef(aliases, ref).some((id) => linked.has(id)),
  );
}

/** The escalation record seq that owns or resolves an incident, if any. */
export function escalationSeqOf(inc: Incident): number | undefined {
  if (inc.disposition?.kind === "escalation")
    return inc.disposition.resolvedSeq;
  if (inc.repeatOf?.kind === "escalation") return inc.repeatOf.resolvedSeq;
  return undefined;
}

function isSettledGreen(check: CheckResult): boolean {
  return check.ok && !check.skipped && !isCleanupUnresolved(check);
}

/**
 * A matching settled green ends the evidence lifetime of an incident that
 * already has a pipeline verdict (pending advisory/`cannot close`, or
 * owned), so a later raise is a recurrence. Pending incidents without a
 * verdict keep pipeline adjudication. The resolved target gate decides: a
 * gate named in the summary/evidence, else the test gate fallback; a record
 * omitting the named gate's check never ends it on an unrelated green.
 * Uncertain matches never address.
 */
const GATE_PROSE = new Set([
  "the",
  "a",
  "an",
  "this",
  "that",
  "each",
  "every",
  "any",
  "some",
  "no",
  "one",
  "ci",
  "pr",
  "goal",
  "error",
  "note",
  "warning",
]);

/** The identifier immediately before a singular "gate" in free text. */
function namedGateToken(text: string): string | undefined {
  const pattern = /(?:^|[^A-Za-z0-9_-])([A-Za-z0-9][A-Za-z0-9_-]*)\s+gate\b/g;
  for (const match of text.matchAll(pattern)) {
    const token = match[1]!;
    if (!GATE_PROSE.has(token.toLowerCase())) return token;
  }
  for (const match of text.matchAll(/^([a-z][a-z0-9_-]*):/gm)) {
    const token = match[1]!;
    if (!GATE_PROSE.has(token.toLowerCase())) return token;
  }
  return undefined;
}

/**
 * Target gate for an incident when no repo gate catalog is available: a
 * check named in the incident text, else a gate token named before "gate",
 * as a line prefix, else an available `tests` or `test` check. A named gate
 * the record omits stays unresolved instead of falling back to tests.
 */
function incidentGateName(
  inc: Incident,
  checks: readonly CheckResult[],
  gateCatalog?: DevCicdGateCatalog,
): string | undefined {
  if (gateCatalog) {
    return resolveDevCicdGateName(
      gateCatalog.gates,
      {
        summary: inc.summary,
        ...(inc.evidence ? { evidence: inc.evidence } : {}),
      },
      gateCatalog.fallbackGate,
    );
  }
  const text = `${inc.evidence ?? ""}\n${inc.summary}`;
  const namedCheck = checks.find((check) => gateNamedInText(check.name, text));
  if (namedCheck) return namedCheck.name;
  const token = namedGateToken(text);
  if (token !== undefined) {
    const opposite =
      token === "tests" ? "test" : token === "test" ? "tests" : undefined;
    if (
      opposite !== undefined &&
      !checks.some((check) => check.name === token)
    ) {
      const alias = checks.find((check) => check.name === opposite);
      if (alias) return alias.name;
    }
    return token;
  }
  return (
    checks.find((check) => check.name === "tests")?.name ??
    checks.find((check) => check.name === "test")?.name
  );
}

export function applyMatchingGreen(
  incidents: Incident[],
  rec: StepRecord,
  gateCatalog?: DevCicdGateCatalog,
): void {
  const checks = rec.checks ?? [];
  if (checks.length === 0) return;
  for (const inc of incidents) {
    if (inc.state === "addressed") continue;
    if (inc.state === "pending" && inc.pipelineSeq === undefined) continue;
    const gateName = incidentGateName(inc, checks, gateCatalog);
    if (
      gateName !== undefined &&
      checks.some((check) => check.name === gateName && isSettledGreen(check))
    )
      inc.state = "addressed";
  }
}
