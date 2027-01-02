/**
 * The published shape of one step record: the merged `started.yaml`/`end.yaml`
 * view `factory records` prints and the store reads. The type is the contract;
 * this schema is the copy editors and query consumers validate against.
 */

import { z } from "zod";
import type { CheckResult } from "../core/checks/types.js";
import {
  CACHE_TTLS,
  type ServedUsage,
  type SessionRef,
  type Stop,
  type TurnAttempt,
  type Usage,
} from "../harness/types.js";
import type { DrainedEpic } from "./dispatch-types.js";
import { OUTPUT_KIND_NAMES } from "./output-kind-types.js";
import { slowFastModeSchema } from "./slow-fast-mode.js";
import { ARCHITECT_REASONS } from "./types/flow.js";
import {
  cicdConcernKindSchema,
  concernSchema,
  devPipelineOutcomeSchema,
  outcomeSchema,
} from "./types/outcome.js";
import {
  PLAN_CHECK_ORIGINS,
  type ParkEvidence,
  type StepRecord,
  type WorkEdits,
} from "./types/records.js";
import { causeSchema } from "./types/state.js";

/** Evaluates to `true` only when `Inferred` covers every key of `Target` (including optional) and admits no unretired extra keys. */
type AssertTrue<T extends true> = T;
type ExactKeys<Target, Inferred, Extra extends PropertyKey = never> = [
  Exclude<keyof Target, keyof Inferred>,
  Exclude<keyof Inferred, keyof Target | Extra>,
] extends [never, never]
  ? true
  : [
      missing: Exclude<keyof Target, keyof Inferred>,
      extra: Exclude<keyof Inferred, keyof Target | Extra>,
    ];

const modelRefSchema = z.object({
  id: z.string().min(1),
  effort: z.string().optional(),
});

const usageSchema = z.object({
  in: z.number(),
  cacheRead: z.number(),
  cacheWrite5m: z.number(),
  cacheWrite1h: z.number(),
  out: z.number(),
  reasoningOut: z.number(),
  costUsd: z.number().optional(),
  listCostUsd: z.number().optional(),
  harnessCostUsd: z.number().optional(),
  tokensReported: z.boolean().optional(),
});

const stopSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("done") }),
  z.object({ kind: z.literal("cancelled") }),
  z.object({
    kind: z.literal("refusal"),
    details: z.string().optional(),
  }),
  z.object({
    kind: z.literal("truncated"),
    cause: z.enum(["max-tokens", "turn-limit"]),
  }),
  z.object({
    kind: z.literal("infra"),
    cause: z.enum([
      "quota",
      "rate",
      "network",
      "auth",
      "crash",
      "overflow",
      "timeout",
      "unavailable",
      "lease-wait",
      "glitch",
      "protocol",
      "killed",
    ]),
    details: z.string().optional(),
    evidence: z
      .object({
        stderrTail: z.string(),
        transcriptTail: z.array(z.string()),
        provenance: z.object({
          origin: z.literal("external"),
          timeoutTier: z.literal("none"),
          abortSignal: z.literal("not-fired"),
          missing: z.array(z.string()),
        }),
      })
      .optional(),
    remedy: z.enum(["redirect-output"]).optional(),
  }),
]);
type _ExactStop = AssertTrue<
  [
    Exclude<Stop, z.infer<typeof stopSchema>>,
    Exclude<z.infer<typeof stopSchema>, Stop>,
  ] extends [never, never]
    ? true
    : false
>;

const sessionRefSchema = z.object({
  harness: z.string().min(1),
  id: z.string().min(1),
  cwd: z.string(),
  model: modelRefSchema,
  lastRequestStartedAt: z.string(),
  retentionTier: z.enum(CACHE_TTLS),
  compacted: z.boolean(),
  cumulativeUsage: usageSchema.optional(),
  contextTokens: z.number().nonnegative().optional(),
  compactedFrom: z.number().nonnegative().optional(),
});

const turnAttemptSchema = z.object({
  model: modelRefSchema,
  stop: stopSchema,
  usage: usageSchema,
  harness: z.string().optional(),
});

const servedUsageSchema = z.object({
  model: modelRefSchema,
  usage: usageSchema,
});

const checkResultSchema = z.object({
  name: z.string(),
  ok: z.boolean(),
  summary: z.string(),
  output: z.string(),
  fingerprint: z.string(),
  repo: z.string().optional(),
  attribution: z.enum(["new", "inherited"]).optional(),
  advisory: z.boolean().optional(),
  details: z.unknown().optional(),
  flaky: z.array(z.string()).optional(),
  skipped: z.boolean().optional(),
  mutatesWorktree: z.boolean().optional(),
  improvements: z.array(z.string()).optional(),
});

const workEditsSchema = z.object({
  files: z.number().int(),
  added: z.number().int(),
  removed: z.number().int(),
});

const refMoveSchema = z.object({
  repoRoot: z.string(),
  ref: z.string(),
  from: z.string(),
  to: z.string(),
});

const baseFallbackSchema = z.object({
  repoRoot: z.string().min(1),
  predecessorBranch: z.string().min(1),
  goalBranch: z.string().min(1),
});

const recordedConcernSchema = concernSchema.extend({
  /** The kernel's ingest id; agents never write one. */
  id: z.string().min(1).optional(),
  /** Kernel ingest only: false on a legacy `fyi` entry; absent means open. */
  open: z.boolean().optional(),
});

const recordedOutcomeSchema = outcomeSchema.safeExtend({
  concerns: z.array(recordedConcernSchema),
});

const drainedEpicSchema = z.object({ epic: z.string(), cause: causeSchema });
type _ExactDrainedEpic = AssertTrue<
  ExactKeys<DrainedEpic, z.infer<typeof drainedEpicSchema>>
>;

const cicdIncidentDispositionSchema = z
  .object({
    identity: z.string().min(1),
    kind: z.enum(["architect", "task", "pipeline"]),
    seq: z.number().int().nonnegative(),
    resolvedSeq: z.number().int().nonnegative().optional(),
    slug: z.string().min(1).optional(),
    outcome: devPipelineOutcomeSchema,
    couldNotStart: z.literal(true).optional(),
    source: z.string().min(1),
    worktree: z.string().min(1),
  })
  .strict();

const cicdPipelineSchema = z.object({
  concernSeq: z.number().int(),
  kind: cicdConcernKindSchema,
  outcome: devPipelineOutcomeSchema,
  summary: z.string().min(1),
  worktree: z.string().min(1),
  couldNotStart: z.literal(true).optional(),
  coalesced: cicdIncidentDispositionSchema.optional(),
});

const cicdEscalationSchema = z.object({
  concernSeq: z.number().int(),
  repairSlug: z.string().min(1),
  gating: z.boolean(),
});

const recordOwnerSchema = z.object({
  launchId: z.string().min(1),
  pid: z.number().int(),
  host: z.string().min(1),
  bootId: z.string().min(1).optional(),
  processStartTime: z.string().min(1).optional(),
});

const recordOrphanEvidenceSchema = z.object({
  reason: z.string().min(1),
  closedBy: z.enum(["recovery", "dispatch"]),
  checkedAt: z.string().min(1),
});

const pmItemDecisionSchema = z
  .object({
    slug: z.string().min(1),
    findings: z.array(z.string()),
    status: z.enum(["open", "decided", "tech-lead-unavailable", "resolved"]),
    pmAnswer: z.string().optional(),
    verdict: z.string().optional(),
    reason: z.string().optional(),
  })
  .strict();

const parkEvidenceSchema = z
  .object({
    step: z.string().min(1).optional(),
    seq: z.number().int().optional(),
    verdict: z.string().min(1).optional(),
    branch: z.string().min(1).optional(),
    commit: z.string().min(1).optional(),
  })
  .strict()
  .refine((evidence) => Object.keys(evidence).length >= 1, {
    message: "parkEvidence must contain at least one field",
  });

/**
 * One record: its start fields, the settled fields `end.yaml` commits, and the
 * agent outcome. Strict: a key here that the store does not read is drift.
 */
const rawStepRecordSchema = z
  .object({
    seq: z.number().int(),
    iteration: z.number().int(),
    slug: z.string().optional(),
    step: z.string().min(1),
    prompt: z.string().min(1).optional(),
    outputKind: z.enum(OUTPUT_KIND_NAMES).optional(),
    flowRevision: z.string().min(1).optional(),
    round: z.number().int(),
    actor: z.enum(["agent", "script"]),
    owner: recordOwnerSchema.optional(),
    architect: z.string().optional(),
    alias: z.string().optional(),
    model: modelRefSchema.optional(),
    attempts: z.array(turnAttemptSchema).optional(),
    served: z.array(servedUsageSchema).optional(),
    repairFindings: z.array(z.string()).optional(),
    asks: z.enum(["outcome", "unfinished", "rescue"]).array().optional(),
    repairFindingsResolved: z.boolean().optional(),
    advisories: z.array(z.string()).optional(),
    launchKind: z
      .enum(["glitch", "change-request", "qa-finding", "failure"])
      .optional(),
    launchReason: z.enum(ARCHITECT_REASONS).optional(),
    planCheckOrigin: z.enum(PLAN_CHECK_ORIGINS).optional(),
    followUpReviewSlugs: z.array(z.string().min(1)).optional(),
    cachedPrefix: z.boolean().optional(),
    taskHash: z.string().optional(),
    /** Retired history: goal-change note lines earlier turns stamped. */
    goalChanges: z.unknown().optional(),
    standaloneUpscope: z.boolean().optional(),
    revision: z.number().int().optional(),
    base: z.string().optional(),
    startCommit: z.string().optional(),
    startTree: z.string().optional(),
    startCommits: z.record(z.string(), z.string()).optional(),
    repo: z.string().optional(),
    platform: z.enum(["linux", "darwin", "windows"]).optional(),
    stop: stopSchema.optional(),
    usage: usageSchema.optional(),
    compactUsage: usageSchema.optional(),
    session: sessionRefSchema.optional(),
    /** Written by earlier releases; no longer read. */
    spawns: z.unknown().optional(),
    commit: z.string().optional(),
    refMoves: z.array(refMoveSchema).optional(),
    report: z.string().optional(),
    reportRepo: z.string().optional(),
    diff: z.string().optional(),
    checkoutWrites: z.array(z.string()).optional(),
    undescribedFields: z.array(z.string()).optional(),
    promptBytes: z.number().int().optional(),
    packBytes: z.number().int().optional(),
    iterationPackBytes: z.number().int().nullable().optional(),
    shownConcerns: z.array(z.string()).optional(),
    /** Pre-uncap history: the retired context-pack truncation flag. */
    packTruncated: z.boolean().optional(),
    /** Retired history: integration heads old codereview records carry. */
    reviewedHeads: z.unknown().optional(),
    transcript: z.string().optional(),
    tree: z.string().optional(),
    headTree: z.string().optional(),
    baseFallback: baseFallbackSchema.optional(),
    outside: z.array(z.string()).optional(),
    checks: z.array(checkResultSchema).optional(),
    reusedFrom: z.number().int().optional(),
    testRuntimesFrom: z.number().int().optional(),
    droppedDiff: z.array(z.string()).optional(),
    /** Retired history: merge losses earlier commit records stamped. */
    lostGoalChanges: z.unknown().optional(),
    /** Retired history: git evidence failures earlier commit records stamped. */
    goalChangeEvidenceErrors: z.unknown().optional(),
    edits: workEditsSchema.optional(),
    testRuns: z.number().int().optional(),
    wallMs: z.number().int().optional(),
    cicdPipeline: cicdPipelineSchema.optional(),
    cicdEscalation: cicdEscalationSchema.optional(),
    outcome: recordedOutcomeSchema.optional(),
    signalKind: z.string().min(1).optional(),
    slowFastMode: slowFastModeSchema.optional(),
    skipped: z.literal(true).optional(),
    orphan: recordOrphanEvidenceSchema.optional(),
    ok: z.boolean().optional(),
    cause: causeSchema.optional(),
    parkEvidence: parkEvidenceSchema.optional(),
    drainedEpics: z.array(drainedEpicSchema).optional(),
    planCheckFindings: z.array(z.string().min(1)).optional(),
    pmItems: z.array(pmItemDecisionSchema).optional(),
    startedAt: z.string(),
    endedAt: z.string().optional(),
  })
  .strict();

export const stepRecordSchema: z.ZodType<StepRecord> = rawStepRecordSchema;

type _ExactUsage = AssertTrue<ExactKeys<Usage, z.infer<typeof usageSchema>>>;
type _ExactSession = AssertTrue<
  ExactKeys<SessionRef, z.infer<typeof sessionRefSchema>>
>;
type _ExactAttempt = AssertTrue<
  ExactKeys<TurnAttempt, z.infer<typeof turnAttemptSchema>>
>;
type _ExactServed = AssertTrue<
  ExactKeys<ServedUsage, z.infer<typeof servedUsageSchema>>
>;
type _ExactCheck = AssertTrue<
  ExactKeys<CheckResult, z.infer<typeof checkResultSchema>>
>;
type _ExactEdits = AssertTrue<
  ExactKeys<WorkEdits, z.infer<typeof workEditsSchema>>
>;
type _ExactStepRecord = AssertTrue<
  ExactKeys<
    // Set on reading an old record, never stored.
    Omit<StepRecord, "folderStep">,
    z.infer<typeof rawStepRecordSchema>,
    | "packTruncated"
    | "reviewedHeads"
    | "spawns"
    | "goalChanges"
    | "lostGoalChanges"
    | "goalChangeEvidenceErrors"
  >
>;
type _ExactParkEvidence = AssertTrue<
  ExactKeys<ParkEvidence, z.infer<typeof parkEvidenceSchema>>
>;
