/**
 * Seeds the durable repair index from repair tasks that predate it or whose
 * index write never happened. The task file is the source of record: its
 * source points at the record that opened it, and its body lists the tests the
 * repair owns, so the same failure keys can be derived on the next report.
 */
import {
  failureKeys,
  persistedFailureKeys,
  updateRepairEntry,
} from "./cicd-repair-index.js";
import { mergedRepairInAllTrees } from "./cicd-repair-landed.js";
import {
  CICD_REPAIR_TYPE,
  type CicdRepairFailure,
  type CicdRepairIndex,
  type CicdSkipEntry,
} from "./cicd-repair-types.js";
import { readSkips } from "./cicd-skip.js";
import {
  adjudicationRepairFailures,
  confirmedAdjudications,
  confirmedAdjudicationIdentities,
  parseGateAdjudications,
} from "./gate-adjudication.js";
import {
  devCicdConcernFingerprint,
  devCicdFileFingerprint,
  resolveDevCicdGateName,
} from "./gate-identity-ledger-identities.js";
import { readGateLedger } from "./gate-identity-ledger-store.js";
import type {
  KernelRuntime,
  State,
  StepRecord,
  TaskFile,
  TaskStatus,
} from "./types.js";
import type { CicdConcernKind } from "./types/outcome.js";

const TEST_LINE = /^- `([^`]+)`$/;
const ADDITIONAL_TEST_LINE = /^- additional test: `([^`]+)`$/;
const KIND_IN_TITLE = /\((failing|flaky|too-slow|too slow|slow)\)/;
const NON_OWNING = new Set<TaskStatus>(["finished", "parked", "cancelled"]);
function cannotOwn(status: TaskStatus | undefined): boolean {
  return status !== undefined && NON_OWNING.has(status);
}

function sourceSeq(source: string, prefix: string): number | undefined {
  const match = new RegExp(`^${prefix} (\\d+)$`).exec(source);
  if (!match) return undefined;
  const seq = Number(match[1]);
  return Number.isInteger(seq) ? seq : undefined;
}

/** Tests a repair brief lists: its template bullets and later additions. */
function testsFromBody(body: string): string[] {
  const tests: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    const match = TEST_LINE.exec(trimmed) ?? ADDITIONAL_TEST_LINE.exec(trimmed);
    const test = match?.[1];
    if (test && !tests.includes(test)) tests.push(test);
  }
  return tests;
}

function causeFromBody(body: string): string | undefined {
  const match = /^Cause: (.+)$/m.exec(body);
  const cause = match?.[1]?.trim();
  return cause ? cause : undefined;
}

function kindFromTitle(title: string): CicdConcernKind | undefined {
  const raw = KIND_IN_TITLE.exec(title)?.[1];
  if (!raw) return undefined;
  return raw === "too slow" || raw === "slow"
    ? "too-slow"
    : (raw as CicdConcernKind);
}

function recordedConcern(
  rec: StepRecord | undefined,
): { kind: CicdConcernKind; summary: string; evidence?: string } | undefined {
  const concern = rec?.outcome?.cicdConcern;
  if (!concern) return undefined;
  return {
    kind: concern.kind,
    summary: concern.summary,
    ...(concern.evidence !== undefined ? { evidence: concern.evidence } : {}),
  };
}

function concernFailures(
  runtime: KernelRuntime,
  task: TaskFile,
  rec: StepRecord | undefined,
  skips: readonly CicdSkipEntry[],
): CicdRepairFailure[] {
  const concern = recordedConcern(rec);
  const ownedSkips = skips.filter((entry) => entry.repairSlug === task.slug);
  const tests = [
    ...new Set([
      ...testsFromBody(task.body),
      ...ownedSkips.flatMap((entry) => entry.tests),
    ]),
  ];
  const kind = concern?.kind ?? kindFromTitle(task.title);
  const summary = concern?.summary ?? causeFromBody(task.body);
  if (!summary) return [];
  const gate = resolveDevCicdGateName(runtime.configs.repo.gates, {
    summary,
    ...(concern?.evidence !== undefined ? { evidence: concern.evidence } : {}),
  });
  const recordRepo = rec?.repo;
  if (tests.length > 0) {
    return tests.map((test) => {
      const repo =
        ownedSkips.find((entry) => entry.tests.includes(test))?.repo ??
        recordRepo;
      return {
        gate,
        ...(repo ? { repo } : {}),
        test,
        ...(kind
          ? { fingerprint: devCicdFileFingerprint(gate, kind, test) }
          : {}),
      };
    });
  }
  if (!kind) return [];
  return [
    {
      gate,
      ...(recordRepo ? { repo: recordRepo } : {}),
      fingerprint: devCicdConcernFingerprint(gate, {
        kind,
        summary,
        ...(concern?.evidence !== undefined
          ? { evidence: concern.evidence }
          : {}),
      }),
    },
  ];
}

function failuresForExistingRepair(
  runtime: KernelRuntime,
  task: TaskFile,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  skips: readonly CicdSkipEntry[],
): CicdRepairFailure[] {
  const adjudicationSeq = sourceSeq(task.source, "gate-adjudication");
  if (adjudicationSeq !== undefined) {
    const rec = records.find((record) => record.seq === adjudicationSeq);
    if (rec) {
      const adjudications = parseGateAdjudications(rec);
      if (adjudications.length > 0) {
        const atOpen = records.filter((record) => record.seq <= rec.seq);
        const owner = tasks.find((candidate) => candidate.slug === rec.slug);
        const confirmed = confirmedAdjudications(
          runtime,
          owner,
          atOpen,
          rec,
          adjudications,
        );
        if (!confirmed) return [];
        return adjudicationRepairFailures(
          confirmed,
          confirmedAdjudicationIdentities(atOpen, rec, confirmed),
        );
      }
    }
  }
  const concernSeq = sourceSeq(task.source, "cicd-concern");
  const rec =
    concernSeq === undefined
      ? undefined
      : records.find((record) => record.seq === concernSeq);
  return concernFailures(runtime, task, rec, skips);
}

/**
 * Adds failure keys for every repair task the index does not list yet. A task
 * whose source and body yield no key stays unindexed rather than guessing.
 */
export async function seedRepairIndex(
  runtime: KernelRuntime,
  index: CicdRepairIndex,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  state: State,
): Promise<boolean> {
  const indexed = new Set(index.repairs.map((entry) => entry.repairSlug));
  const unindexed = tasks.filter(
    (task) =>
      task.type === CICD_REPAIR_TYPE &&
      !indexed.has(task.slug) &&
      !cannotOwn(state.tasks[task.slug]?.status),
  );
  if (unindexed.length === 0) return false;
  const skips = readSkips(runtime.store.goalDir);
  const ledger = await readGateLedger(runtime.store);
  let changed = false;
  for (const task of unindexed) {
    // Retirement: skip repairs already landed in every tree.
    if (await mergedRepairInAllTrees(runtime, state, records, task.slug))
      continue;
    const protectedKeys = new Set(
      index.repairs
        .filter(
          (entry) =>
            entry.repairSlug !== task.slug &&
            !cannotOwn(state.tasks[entry.repairSlug]?.status),
        )
        .flatMap((entry) => entry.keys),
    );
    const ledgerFailures: CicdRepairFailure[] = ledger.entries
      .filter(
        (entry) => entry.owner?.kind === "task" && entry.owner.id === task.slug,
      )
      .map((entry) => ({
        gate: entry.gate,
        ...(entry.repo ? { repo: entry.repo } : {}),
        fingerprint: entry.fingerprint,
      }));
    const keys = (
      persistedFailureKeys(task.body) ?? [
        ...new Set([
          ...failureKeys(ledgerFailures),
          ...failureKeys(
            failuresForExistingRepair(runtime, task, tasks, records, skips),
          ),
        ]),
      ]
    ).filter((key) => !protectedKeys.has(key));
    if (keys.length === 0) continue;
    const source = task.source || `task ${task.slug}`;
    if (updateRepairEntry(index, task.slug, keys, source)) changed = true;
  }
  return changed;
}
