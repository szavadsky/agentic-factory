/** Opening the urgent CI/CD repair tasks confirmed gate adjudications call for. */

import path from "node:path";
import { openCicdRepair } from "./cicd-repair.js";
import type { CicdRepairFailure } from "./cicd-repair-types.js";
import {
  confirmedAdjudicationIdentities,
  confirmedAdjudications,
  isWrongRuleDisposition,
  parseGateAdjudications,
} from "./gate-adjudication.js";
import type { GateFailureIdentity } from "./gate-identity-ledger-types.js";
import { UNIDENTIFIED_GATE_FAILURE } from "./gate-predicates.js";
import { reviewOutput } from "./output-kind.js";
import { recordDirName } from "./store.js";
import type {
  GateAdjudication,
  KernelRuntime,
  State,
  StepRecord,
} from "./types.js";

function adjudicationRecordDir(
  runtime: KernelRuntime,
  rec: StepRecord,
): string | undefined {
  const recordsDir = runtime.store.recordsDir;
  if (typeof recordsDir !== "string" || recordsDir.length === 0) {
    return undefined;
  }
  return path.join(recordsDir, recordDirName(rec.seq, rec));
}

function adjudicationTask(
  runtime: KernelRuntime,
  rec: StepRecord,
  slug: string,
  confirmed: readonly GateAdjudication[],
) {
  const first = confirmed[0]!;
  const namedFor = (adjudication: GateAdjudication): string => {
    const repo = adjudication.repo ? `${adjudication.repo}/` : "";
    const gate = adjudication.test
      ? `${adjudication.gate}/${adjudication.test}`
      : adjudication.gate;
    return `${repo}${gate}`;
  };
  const adjudications = confirmed.map((adjudication) => {
    const label = namedFor(adjudication);
    return `${label}: ${adjudication.disposition} — ${adjudication.evidence}`;
  });
  const adjudicationRecord = adjudicationRecordDir(runtime, rec);
  const named = namedFor(first);
  const wrongRuleNote = isWrongRuleDisposition(first.disposition)
    ? "; narrow the rule"
    : "";
  return {
    kind:
      first.disposition === "flaky" ? ("flaky" as const) : ("failing" as const),
    cause: `${named}: ${first.disposition} — ${first.evidence}${wrongRuleNote} (confirmed by ${rec.step} on ${slug})`,
    tests: [
      ...new Set(
        confirmed.flatMap((adjudication) =>
          adjudication.test ? [adjudication.test] : [],
        ),
      ),
    ],
    ...(first.repo ? { repo: first.repo } : {}),
    evidence: {
      adjudications,
      ...(adjudicationRecord !== undefined ? { adjudicationRecord } : {}),
    },
  };
}

function adjudicationRepairFailures(
  confirmed: readonly GateAdjudication[],
  identities: ReadonlyMap<GateAdjudication, GateFailureIdentity[]>,
): CicdRepairFailure[] {
  const failures: CicdRepairFailure[] = [];
  const seen = new Set<string>();
  const add = (failure: CicdRepairFailure): void => {
    const key = `${failure.repo ?? ""}\u0000${failure.gate}\u0000${failure.test ?? ""}\u0000${failure.fingerprint ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    failures.push(failure);
  };
  for (const adjudication of confirmed) {
    if (adjudication.test !== undefined) {
      add({
        ...(adjudication.repo ? { repo: adjudication.repo } : {}),
        gate: adjudication.gate,
        test: adjudication.test,
      });
    }
    const found = identities.get(adjudication) ?? [];
    for (const identity of found) {
      add({
        ...(identity.repo ? { repo: identity.repo } : {}),
        gate: identity.gate,
        fingerprint: identity.fingerprint,
      });
    }
    if (adjudication.test === undefined && found.length === 0) {
      add({
        ...(adjudication.repo ? { repo: adjudication.repo } : {}),
        gate: adjudication.gate,
        fingerprint: UNIDENTIFIED_GATE_FAILURE,
      });
    }
  }
  return failures;
}

/**
 * Opens one urgent repair task per record whose confirmed adjudications let
 * its task past a red gate. Repairs are keyed by failure: a repeat of a
 * failure already owned reuses its repair, and a task carrying the record's
 * `gate-adjudication <seq>` source is never opened twice. The repair task
 * itself never blocks dispatch.
 */
export async function settleGateAdjudications(
  runtime: KernelRuntime,
  snapshot: State,
): Promise<void> {
  const tasks = await runtime.store.listTasks();
  const records = [...(await runtime.store.listRecords())].sort(
    (a, b) => a.seq - b.seq,
  );
  const bySlug = new Map(tasks.map((task) => [task.slug, task]));
  const opened = new Set(
    tasks
      .map((task) => task.source)
      .filter((source) => source.startsWith("gate-adjudication ")),
  );
  const known = snapshot.tasks;
  for (const rec of records) {
    if (!rec.slug || !reviewOutput.isCompleted(rec.outcome)) continue;
    const slug = rec.slug;
    if (reviewOutput.verdictOf(rec.outcome) === "reject") continue;
    if (Object.keys(known).length > 0 && !(slug in known)) continue;
    const source = `gate-adjudication ${rec.seq}`;
    if (opened.has(source)) continue;
    const parsedAdjudications = parseGateAdjudications(rec);
    if (parsedAdjudications.length === 0) continue;
    const confirmed = confirmedAdjudications(
      runtime,
      bySlug.get(slug),
      records,
      rec,
      parsedAdjudications,
    );
    if (!confirmed || confirmed.length === 0) continue;
    const task = adjudicationTask(runtime, rec, slug, confirmed);
    const failures = adjudicationRepairFailures(
      confirmed,
      confirmedAdjudicationIdentities(records, rec, confirmed),
    );
    await openCicdRepair(runtime, {
      concernSeq: rec.seq,
      ...task,
      source,
      failures,
    });
    opened.add(source);
  }
}
