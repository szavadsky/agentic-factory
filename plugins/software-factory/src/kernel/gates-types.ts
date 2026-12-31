/** The gate types: what a producer's output normalises into, and one declared gate run. */

import type { Finding, FindingOverflow } from "../core/checks/findings.js";
import type { CheckResult } from "../core/checks/types.js";
import type { HostSpeedMeasurement } from "../core/host-speed-types.js";
import type { LeaseSemaphoreRequest } from "../core/lease-store-types.js";
import type { Os } from "../core/os/index.js";
import type { ProcessResult } from "../core/proc.js";
import type { RunBudget } from "../core/run-budget-types.js";
import type { GateLeaseRequest } from "./gate-lease-request.js";
import type { InfraHandlingState } from "./infra-types.js";
import type { TestRunConditions } from "./run-conditions-types.js";
import type { DrainController } from "./signals-types.js";
import type { ConfigBundle, StepRecord } from "./types.js";

/**
 * The kernel surface a gate reads: configs, paths, records, infra handling and
 * drain signals.
 */
export interface GateEnv {
  configs: ConfigBundle;
  paths: { repoRoot: string };
  store: { goalDir: string; listRecords?: () => Promise<StepRecord[]> };
  infraHandling?: Pick<InfraHandlingState, "advisoryGates">;
  signals?: Pick<DrainController, "signal">;
}

/** Where a gate's findings came from: a report file or the captured stream. */
export type FindingSource = "report" | "regex" | "log";

/** What a gate producer knows about its own run but the signature reader cannot. */
export interface GateCheckMeta {
  /** Absolute directories the gate ran from; their prefixes are not identity. */
  roots: string[];
}

/** The host surface a gate needs: shell scratch checks, and platform when known. */
export type GateOs = Pick<Os, "shellScratchProblems"> &
  Partial<Pick<Os, "platform">>;

export interface CappedGateOutput {
  output: string;
  /** The head was dropped; the display is the tail of a longer log. */
  truncated: boolean;
  /** The complete captured text, root-normalised, before the display cut. */
  evidence: string;
}

/**
 * What one gate run's capture lost and the identity evidence it kept in place:
 * a bounded display, the complete diagnostic lines behind it, and the finding
 * cap's overflow. Judgment reads this before the display tail decides anything.
 */
export interface GateCapture {
  /** The display output dropped head lines. */
  displayTruncated: boolean;
  /** Bytes the process capture dropped from the middle; the evidence is incomplete. */
  droppedBytes: number;
  /** Where the findings came from; a report file is independent of the stream. */
  findingSource?: FindingSource;
  /** The failure identity is incomplete; a matching tail must not inherit. */
  identityIncomplete?: true;
  /** Root-normalised complete diagnostic lines, kept when only the display was cut. */
  lines?: string[];
  /** Findings beyond the record's cap. */
  findingOverflow?: FindingOverflow;
}

/** One sampled value at a gate's start and at its end. */
export interface GateLoadSpan {
  start: number;
  end: number;
}

/** What a gate record keeps of the host it ran on. */
export interface GateLoad {
  /** Host 1-minute load average when the command started and ended. */
  load: GateLoadSpan;
  /** Gate commands running here at its start and end, the gate itself included. */
  runningGates: GateLoadSpan;
}

/** The seam cleanup failure recorded beside the command verdict. */
export interface GateCleanupFailure {
  kind: "infra";
  cause: string;
}

/** One gate command's result, host pressure, and evidence roots. */
export interface GateCommandRun {
  result: ProcessResult;
  load: GateLoad;
  hostSpeed?: HostSpeedMeasurement;
  /** The budget that bounded this command's run. */
  runBudget?: RunBudget;
  /** The checkout or probe cwd plus every resolved gate scratch directory. */
  roots: string[];
  /** The unresolved seam cleanup kept alongside the command result. */
  cleanup?: GateCleanupFailure;
}

/** A check that could not run; the baseline never records one as red. */
export interface GateInfra {
  kind: "infra";
  cause: string;
  load?: GateLoadSpan;
  runningGates?: GateLoadSpan;
}

/** The run a gate's run alone replaced, kept as the infra agent's second log. */
export interface GateFirstRun extends Partial<GateLoad> {
  summary: string;
  output: string;
}

/** One gate's declared artifacts, already read and root-normalised by the caller. */
export interface GateArtifacts {
  /** The gate's exit code; null when it was killed or timed out. */
  exitCode: number | null;
  /** The raw report texts the gate declared and wrote, keyed by format. */
  junit?: string;
  ctrf?: string;
  sarif?: string;
  /** The runner's conditions sidecar beside its JUnit report, when written. */
  conditions?: string;
  /** The complete captured gate output, bounded and root-normalised. */
  log: string;
}

export interface GateReports {
  contents: Pick<GateArtifacts, "junit" | "ctrf" | "sarif" | "conditions">;
  /** A missing, empty or unreadable report is a note, never the settler. */
  note?: string;
  /** Error findings inside a well-formed junit, ctrf or sarif report are part of the verdict alongside the exit code. */
  reportDecides: boolean;
}

/** One declared gate run: its command result and the check built from it. */
export interface DeclaredGateRun {
  res: ProcessResult;
  check: CheckResult;
  /** The budget that bounded this declared gate run. */
  runBudget?: RunBudget;
}

/** Where a gate reads a semaphore's declared maximum; it never queues here. */
export interface SemaphoreLimits {
  limit(name: string): number | undefined;
}

/** Per-semaphore resolution and fallbacks for gate lease declarations. */
export interface GateLeaseDeclarations {
  declaredIn?: string;
  scope?: string;
  resolve?: (name: string) => LeaseSemaphoreRequest | undefined;
}
/** Source metadata for a gate's lease requests. */
export type GateLeaseOptions =
  string | GateLeaseRequest | GateLeaseDeclarations;

/** Normalised findings and optional passing per-test runtimes from one gate's reports. */
export interface NormalisedGateReports {
  findings: Finding[];
  /** Where the findings came from: a report file, declared regexes or the log lines. */
  findingSource: FindingSource;
  /** What the record's finding cap dropped; absent when it kept the complete set. */
  findingOverflow?: FindingOverflow;
  testRuntimes?: Record<string, number>;
  /** The conditions the run reported, plus the report's distinct file count. */
  testRunConditions?: TestRunConditions;
}
