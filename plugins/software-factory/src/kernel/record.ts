import type { CheckResult } from "../core/checks/types.js";
import { git } from "../core/git/exec.js";
import { errorMessage } from "../core/text.js";
import { makeCause } from "./cause.js";
import { newGateFailures, stampAttribution } from "./gates.js";
import { implementOutput, qaOutput } from "./output-kind.js";
import type { GateFlake, SpikeFinishTarget } from "./record-types.js";
import {
  reviewConcernAt,
  reviewConcernText,
  reviewItems,
} from "./review-items.js";
import { committedSpikeReport } from "./spike-report.js";
import { spikeReportRef } from "./spike-report-ref.js";
import {
  extractTimingConcerns,
  timingConcernOutcome,
} from "./timing-concerns.js";
import type {
  ArtifactStore,
  Cause,
  Concern,
  LaunchKind,
  Outcome,
  ParkEvidence,
  RecordEnd,
  RecordStart,
  StepRecord,
  TaskFile,
  WorkEdits,
} from "./types.js";

export type { SpikeFinishTarget } from "./record-types.js";

/**
 * UTF-8 bytes of the iteration context pack a record measured. Accounting-aware
 * records keep it separate from legacy map bytes in `iterationPackBytes`
 * (null when none was measured); legacy records used `packBytes` for the same
 * iteration-pack measurement.
 */
export function iterationPackBytesOf(
  record: Pick<StepRecord, "packBytes" | "iterationPackBytes">,
): number | undefined {
  if (record.iterationPackBytes !== undefined) {
    return record.iterationPackBytes ?? undefined;
  }
  return record.packBytes;
}

export function scriptMeta(
  iteration: number,
  step: string,
  opts: {
    slug?: string;
    round?: number;
    revision?: number;
    architect?: string;
    flowRevision?: string;
  } = {},
): RecordStart {
  return {
    iteration,
    step,
    round: opts.round ?? 1,
    actor: "script",
    ...(opts.slug ? { slug: opts.slug } : {}),
    ...(opts.revision !== undefined ? { revision: opts.revision } : {}),
    ...(opts.architect ? { architect: opts.architect } : {}),
    ...(opts.flowRevision ? { flowRevision: opts.flowRevision } : {}),
  };
}

/** Opens a checks record before the gate run; `finishChecks` closes it after. */
export async function startChecks(
  store: ArtifactStore,
  meta: {
    iteration: number;
    slug: string;
    round: number;
    architect?: string;
    flowRevision?: string;
  },
  opts: { step?: string } = {},
) {
  return store.startRecord(
    scriptMeta(meta.iteration, opts.step ?? "checks", meta),
  );
}

/** Closes an open turn record with a minimal infra end when a step throws before finishing. */
export async function finishWithInfraError(
  turn: { finish(end: RecordEnd): Promise<StepRecord> },
  err: unknown,
  opts: { tree?: string } = {},
): Promise<StepRecord> {
  const detail = errorMessage(err).trim() || "step failed before finish";
  return turn.finish({
    stop: { kind: "infra", cause: "crash", details: detail },
    ok: false,
    cause: makeCause("infra", detail),
    ...(opts.tree !== undefined ? { tree: opts.tree } : {}),
  });
}

/**
 * Closes a record opened by `startChecks` with the gate results and wall time.
 * `tree` stamps the gated tree so the flake re-run keys once per tree.
 * `reusedFrom` marks a record that reuses a judged run's gate results instead
 * of running gates: it stamps no wall and no test run, so metrics never charge
 * the same gates twice.
 */
export async function finishChecks(
  turn: {
    meta: { startedAt: string };
    finish(end: RecordEnd): Promise<StepRecord>;
  },
  checks: CheckResult[],
  opts: {
    preexisting?: ReadonlySet<string>;
    tree?: string;
    reusedFrom?: StepRecord;
    cause?: Cause;
  } = {},
): Promise<StepRecord> {
  const started = Date.parse(turn.meta.startedAt);
  const wallMs = Number.isFinite(started)
    ? Math.max(0, Date.now() - started)
    : 0;
  const preexisting = opts.preexisting ?? new Set<string>();
  const reused = opts.reusedFrom;
  const timing = extractTimingConcerns(checks);
  return turn.finish({
    ok: newGateFailures(timing.markedChecks, preexisting).length === 0,
    checks: stampAttribution(timing.markedChecks, preexisting),
    testRuns: reused ? 0 : timing.markedChecks.length,
    wallMs: reused ? 0 : wallMs,
    ...(reused ? { reusedFrom: reused.seq } : {}),
    ...(opts.tree !== undefined ? { tree: opts.tree } : {}),
    ...(opts.cause !== undefined ? { cause: opts.cause } : {}),
    ...timingConcernOutcome(timing.concerns),
  });
}

/**
 * A gate that proved itself flaky: red, then green on the same tree. The cause
 * names each gate with its red-run failing tests; the red checks stay on the
 * record so the flake's own fix has the output the green checks record drops.
 */
export async function appendGateFlake(
  store: ArtifactStore,
  meta: {
    iteration: number;
    slug: string;
    round: number;
    architect?: string;
    flowRevision?: string;
  },
  flake: { tree?: string; flakes: GateFlake[]; checks: CheckResult[] },
): Promise<void> {
  const cause = flake.flakes
    .map((entry) => `${entry.gate}: ${entry.tests.join(", ")}`)
    .join("; ");
  await store.appendRecord(scriptMeta(meta.iteration, "gate-flake", meta), {
    ok: true,
    cause: makeCause("gate-flake", cause),
    checks: flake.checks,
    ...(flake.tree !== undefined ? { tree: flake.tree } : {}),
  });
}

/** Files and lines one commit changed, parsed from `git show --numstat`. */
export async function commitEdits(
  cwd: string,
  commit: string | null,
): Promise<WorkEdits> {
  if (!commit) return { files: 0, added: 0, removed: 0 };
  const shown = await git(cwd, ["show", "--numstat", "--format=", commit], {
    allowFail: true,
  });
  if (shown.code !== 0) return { files: 0, added: 0, removed: 0 };
  let files = 0;
  let added = 0;
  let removed = 0;
  for (const line of shown.stdout.split("\n")) {
    const match = /^(\d+|-)\t(\d+|-)\t/.exec(line);
    if (!match) continue;
    files += 1;
    if (match[1] !== "-") added += Number(match[1]);
    if (match[2] !== "-") removed += Number(match[2]);
  }
  return { files, added, removed };
}

/** The last-call reviewer concerns, recorded as debt once the item merges. */
export async function appendDebt(
  store: ArtifactStore,
  meta: {
    iteration: number;
    slug: string;
    round: number;
    architect?: string;
    flowRevision?: string;
  },
  concerns: Concern[],
  fallback: string,
  summary = "last-call review concerns recorded as debt",
): Promise<void> {
  // Concerns already marked debt live on the review record; only the rest need
  // converting, or the summary would report the same debt twice.
  const unconverted = concerns.filter((c) => c.kind !== "debt");
  const debt: Concern[] =
    unconverted.length > 0
      ? unconverted.map((c) => ({
          kind: "debt",
          text: c.text,
          ...(c.evidence ? { evidence: c.evidence } : {}),
        }))
      : concerns.length === 0
        ? [{ kind: "debt", text: fallback }]
        : [];
  if (debt.length === 0) return;
  await store.appendRecord(scriptMeta(meta.iteration, "debt", meta), {
    ok: true,
    outcome: {
      status: "done",
      summary,
      concerns: debt,
      forward: [],
    },
  });
}

/**
 * A park's launch kind from its kind: infra-like parks are glitches, review
 * rounds spent on change requests are change requests, everything else failed.
 * The kind is the closed vocabulary, so a detail quoting the verdict enum
 * (`approve | changes | reject`) never decides the launch kind.
 */
export function parkLaunchKind(cause: Cause): LaunchKind {
  if (
    cause.kind === "overflow" ||
    cause.kind === "infra" ||
    cause.kind === "infra-repeat"
  ) {
    return "glitch";
  }
  if (cause.kind === "change-requests-exhausted") return "change-request";
  return "failure";
}

/**
 * A park records the task revision it ends: a later amend bumps the file's
 * revision, and derive then ignores the parks of the revisions it amended past.
 */
export async function appendPark(
  store: ArtifactStore,
  meta: {
    iteration: number;
    slug: string;
    round: number;
    revision: number;
    architect?: string;
    flowRevision?: string;
  },
  cause: Cause,
  evidence?: ParkEvidence,
): Promise<void> {
  await store.appendRecord(
    scriptMeta(meta.iteration, "park", {
      slug: meta.slug,
      round: meta.round,
      revision: meta.revision,
      architect: meta.architect,
      ...(meta.flowRevision ? { flowRevision: meta.flowRevision } : {}),
    }),
    {
      ok: true,
      cause,
      launchKind: parkLaunchKind(cause),
      ...(evidence && Object.keys(evidence).length > 0
        ? { parkEvidence: evidence }
        : {}),
    },
  );
}

/** The concern raised by a stopping task ending (`blocked`, `moot`, or `do-not-integrate`). */
export const ENDING_CONCERN_STEP = "task-ending-concern";

/** Records one task-ending concern once per kind+text identity so the funnel picks it up. */
export async function appendEndingConcern(
  store: ArtifactStore,
  meta: {
    iteration: number;
    slug: string;
    round: number;
    architect?: string;
    flowRevision?: string;
  },
  concern: Concern,
): Promise<void> {
  const existing = await store.listRecords();
  const recorded = existing.some(
    (rec) =>
      rec.step === ENDING_CONCERN_STEP &&
      rec.slug === meta.slug &&
      rec.outcome?.concerns.some(
        (c) => c.kind === concern.kind && c.text === concern.text,
      ),
  );
  if (recorded) return;
  await store.appendRecord(
    scriptMeta(meta.iteration, ENDING_CONCERN_STEP, meta),
    {
      ok: true,
      outcome: {
        status: "done",
        summary: concern.text,
        concerns: [concern],
        forward: [],
      },
    },
  );
}

export async function appendFinish(
  store: ArtifactStore,
  repoDirs: readonly (string | SpikeFinishTarget)[],
  meta: {
    iteration: number;
    slug: string;
    round: number;
    architect?: string;
    flowRevision?: string;
    cause?: Cause;
  },
  task: TaskFile,
  commit?: string,
  cause?: Cause,
): Promise<void> {
  // A spike's report has one copy: the one its commit carries. The record
  // references `<commit>:<report path>` plus the checkout owning the commit;
  // nothing is copied into the goal.
  const finishReport =
    task.kind === "spike" && !task.nogit && meta.cause?.kind !== "already-done"
      ? await spikeFinishReport(repoDirs, task.slug, commit)
      : undefined;
  await store.appendRecord(scriptMeta(meta.iteration, "finish", meta), {
    ok: true,
    commit,
    ...(meta.cause !== undefined ? { cause: meta.cause } : {}),
    ...(finishReport ?? {}),
    ...(cause ? { cause } : {}),
  });
}

/** The finish record's report reference plus its owning checkout, once a checkout is known to carry it. Scans in order; the first non-blank carrier wins. */
async function spikeFinishReport(
  repoDirs: readonly (string | SpikeFinishTarget)[],
  slug: string,
  fallbackCommit?: string,
): Promise<{ report: string; reportRepo: string } | undefined> {
  let blankFallback: { report: string; reportRepo: string } | undefined;
  for (const entry of repoDirs) {
    const reportRepo = typeof entry === "string" ? entry : entry.reportRepo;
    const probeDir =
      typeof entry === "string" ? entry : (entry.probeDir ?? entry.reportRepo);
    const commit =
      typeof entry === "string"
        ? fallbackCommit
        : (entry.commit ?? fallbackCommit);
    if (!commit) continue;
    const ref = spikeReportRef(commit, slug);
    const report = await committedSpikeReport(probeDir, ref);
    if (report === null) continue;
    if (report.trim() !== "") return { report: ref, reportRepo };
    blankFallback ??= { report: ref, reportRepo };
  }
  return blankFallback;
}

/** A task an explicit leave decision cancels; the slug stays spent. */
export async function appendCancel(
  store: ArtifactStore,
  meta: {
    iteration: number;
    slug: string;
    round: number;
    architect?: string;
    flowRevision?: string;
  },
  cause: Cause,
): Promise<void> {
  await store.appendRecord(scriptMeta(meta.iteration, "cancel", meta), {
    ok: true,
    cause,
  });
}

/** A fix turn's dispositions: its summary plus one numbered line per reply. */
export function formatFixDispositions(
  outcome: Outcome,
  prior?: Outcome,
): string {
  const lines: string[] = [];
  const summary = outcome.summary.trim();
  if (summary) lines.push(summary);
  for (const entry of implementOutput.repliesOf(outcome)) {
    const concern =
      prior && qaOutput.qaReport(prior) === undefined
        ? reviewConcernAt(prior, entry.finding)
        : undefined;
    lines.push(
      `- finding ${entry.finding}${concern ? ` (concern ${reviewConcernText(concern)})` : ""}: ${entry.reply.trim()}`,
    );
  }
  return lines.join("\n");
}

/** Review findings for prompts: summary, then numbered findings and non-dismissed concerns, then forward lines. */
export function formatReviewFindings(outcome: Outcome): string {
  const lines: string[] = [];
  const summary = outcome.summary.trim();
  if (summary) lines.push(summary);
  for (const item of reviewItems(outcome)) {
    const text =
      item.finding !== undefined
        ? item.finding
        : reviewConcernText(item.concern!);
    lines.push(`${item.position}. ${text}`);
  }
  lines.push(...outcome.forward.map((f) => `- forward: ${f}`));
  return lines.join("\n");
}

/**
 * QA findings for the author: the summary, then one numbered finding per
 * entry so a reply's `finding` is the entry's position.
 */
function formatQaFindings(outcome: Outcome): string {
  const lines: string[] = [];
  const summary = outcome.summary.trim();
  if (summary) lines.push(summary);
  for (const [index, finding] of (
    qaOutput.qaReport(outcome)?.findings ?? []
  ).entries())
    lines.push(`${index + 1}. ${finding.trim()}`);
  return lines.join("\n");
}

/** The findings the current acceptance step sent back, reviewer or QA. */
export function formatAcceptanceFindings(outcome: Outcome): string {
  return qaOutput.qaReport(outcome)
    ? formatQaFindings(outcome)
    : formatReviewFindings(outcome);
}
