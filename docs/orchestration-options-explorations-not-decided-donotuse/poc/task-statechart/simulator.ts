/**
 * Differential simulator: phase-driven records generated against the real
 * `reduceTask`, compared with the XState machine fold after every record.
 */
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { processConfigSchema } from "../../../../plugins/software-factory/src/kernel/config.js";
import { reduceTask } from "../../../../plugins/software-factory/src/kernel/derive-task.js";
import { rec, script, task } from "../../../../plugins/software-factory/test/kernel/helpers.js";
import type {
  FlowDefinition,
  StepRecord,
  TaskFile,
  TaskKind,
} from "../../../../plugins/software-factory/src/kernel/types.js";
import { createFoldSession, type TaskSummary } from "./fold.js";
import { buildFlowMeta, type StepKind } from "./model.js";

const CONFIG_PATH = path.resolve(
  import.meta.dir,
  "../../../../plugins/software-factory/config/process.yaml",
);

export interface ProcessFlows {
  flows: Record<string, FlowDefinition>;
  kinds: Record<string, { kind: TaskKind; nogit: boolean; type: string }>;
}

export function loadPackageFlows(): ProcessFlows {
  const raw = yaml.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  const parsed = processConfigSchema.parse(raw) as {
    flows: Record<string, FlowDefinition>;
    taskTypes: Record<
      string,
      { flow: string; kind: TaskKind; nogit: boolean; reserved: boolean }
    >;
  };
  const kinds: ProcessFlows["kinds"] = {};
  for (const name of Object.keys(parsed.flows)) {
    const [typeName, def] =
      Object.entries(parsed.taskTypes).find(
        ([, def]) => def.flow === name && !def.reserved,
      ) ?? [];
    kinds[name] = def
      ? { kind: def.kind, nogit: def.nogit, type: typeName! }
      : { kind: "development", nogit: false, type: name };
  }
  return { flows: parsed.flows, kinds };
}

// Seeded PRNG (mulberry32).
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length) % items.length]!;
}

/** Map real TaskReduction fields onto the fold summary shape. */
export function summarizeReal(r: ReturnType<typeof reduceTask>): TaskSummary {
  const out: TaskSummary = {
    phase: r.phase,
    round: r.round,
    decideCalls: r.decideCalls,
  };
  if (r.park) out.parkKind = r.park.kind;
  if (r.pendingSignal) out.pendingSignalKind = r.pendingSignal.kind;
  if (r.verdict !== undefined) out.verdict = r.verdict;
  return out;
}

export function summariesEqual(a: TaskSummary, b: TaskSummary): boolean {
  return (
    a.phase === b.phase &&
    a.round === b.round &&
    (a.parkKind ?? null) === (b.parkKind ?? null) &&
    (a.pendingSignalKind ?? null) === (b.pendingSignalKind ?? null) &&
    (a.verdict ?? null) === (b.verdict ?? null) &&
    a.decideCalls === b.decideCalls
  );
}

export interface Mismatch {
  flow: string;
  run: number;
  recordIndex: number;
  records: StepRecord[];
  real: TaskSummary;
  fold: TaskSummary;
  machineState: unknown;
}

export interface FeatureCounts {
  [key: string]: number;
}

export interface DifferentialReport {
  runsPerFlow: number;
  maxRecords: number;
  flows: string[];
  runs: number;
  recordsCompared: number;
  mismatches: Mismatch[];
  mismatchCount: number;
  features: FeatureCounts;
  byFlow: Record<
    string,
    { runs: number; recordsCompared: number; mismatchCount: number }
  >;
}

export interface DifferentialOptions {
  runsPerFlow: number;
  maxRecords: number;
  seed: number;
  flowNames?: string[];
  stopAfterMismatches?: number;
}

interface SimState {
  seq: number;
  simTree: string;
  lastGreenTree?: string;
  lastCrashStep?: string;
  cleanlinessLine: string;
}

type AnyOutcome = NonNullable<StepRecord["outcome"]>;

interface Ctx {
  flow: string;
  flowDef: FlowDefinition;
  task: TaskFile;
  rng: () => number;
  meta: ReturnType<typeof buildFlowMeta>;
  stats: FeatureCounts;
  sim: SimState;
}

function outcomeBase(summary: string): AnyOutcome {
  return { status: "done", summary, concerns: [], forward: [] };
}

function nextSeq(sim: SimState): number {
  const seq = sim.seq;
  sim.seq += 1;
  return seq;
}

function recordAgent(
  ctx: Ctx,
  step: string,
  round: number,
  patch: Partial<StepRecord>,
): StepRecord {
  const seq = nextSeq(ctx.sim);
  return rec(seq, {
    slug: "a",
    step,
    round,
    startedAt: new Date(seq).toISOString(),
    ...patch,
  });
}

function recordScript(
  ctx: Ctx,
  step: string,
  round: number,
  patch: Partial<StepRecord>,
): StepRecord {
  const seq = nextSeq(ctx.sim);
  return script(seq, {
    slug: "a",
    step,
    round,
    startedAt: new Date(seq).toISOString(),
    ...patch,
  });
}

function countFeature(ctx: Ctx, key: string): void {
  ctx.stats[key] = (ctx.stats[key] ?? 0) + 1;
}

/** A common failure record (or undefined when no failure is rolled). */
function maybeFailure(
  ctx: Ctx,
  step: string,
  round: number,
  kind: StepKind,
): { record: StepRecord; feature: string } | undefined {
  const rng = ctx.rng;
  // Crash repeats are biased so the two-strike signal is exercised.
  if (ctx.sim.lastCrashStep === step && rng() < 0.55) {
    const cause = pick(rng, ["crash", "timeout", "killed"] as const);
    ctx.sim.lastCrashStep = step;
    return {
      feature: "crash-second",
      record: recordAgent(ctx, step, round, {
        round,
        ok: false,
        outcome: undefined,
        stop: {
          kind: "infra",
          cause,
          details: `${cause} on ${step}`,
        },
      }),
    };
  }
  if (rng() >= 0.17) {
    ctx.sim.lastCrashStep = undefined;
    return undefined;
  }
  const roll = rng();
  let record: StepRecord;
  let feature: string;
  if (roll < 0.12) {
    feature = "blocked";
    record = recordAgent(ctx, step, round, {
      tree: `tree-f-${ctx.sim.seq}`,
      outcome: {
        status: "blocked",
        summary: "blocked by a prerequisite",
        concerns: [],
        forward: [],
      },
    });
  } else if (roll < 0.24) {
    feature = "failed";
    record = recordAgent(ctx, step, round, {
      tree: `tree-f-${ctx.sim.seq}`,
      outcome: {
        status: "failed",
        summary: "failed to deliver",
        concerns: [],
        forward: [],
      },
    });
  } else if (roll < 0.36) {
    feature = "refused";
    record = recordAgent(ctx, step, round, {
      ok: false,
      stop: { kind: "refusal", details: "declined the request" },
      outcome: undefined,
    });
  } else if (roll < 0.47) {
    feature = "truncated";
    record = recordAgent(ctx, step, round, {
      stop: { kind: "truncated", cause: "max-tokens" },
      outcome: undefined,
    });
  } else if (roll < 0.56) {
    feature = "cancelled";
    record = recordAgent(ctx, step, round, {
      stop: { kind: "cancelled" },
      outcome: undefined,
    });
  } else if (roll < 0.65) {
    feature = "infra-free";
    record = recordAgent(ctx, step, round, {
      stop: { kind: "infra", cause: "quota" },
      outcome: undefined,
    });
  } else if (roll < 0.79) {
    feature = "crash";
    const cause = pick(rng, ["crash", "timeout", "killed"] as const);
    ctx.sim.lastCrashStep = step;
    record = recordAgent(ctx, step, round, {
      ok: false,
      stop: { kind: "infra", cause, details: `${cause} on ${step}` },
      outcome: undefined,
    });
  } else if (roll < 0.86) {
    feature = "recovery-sealed";
    record = recordAgent(ctx, step, round, {
      ok: false,
      stop: { kind: "infra", cause: "crash", details: "dead launch" },
      outcome: undefined,
      orphan: {
        reason: "record left unended by a dead launch",
        closedBy: "recovery",
        checkedAt: new Date(0).toISOString(),
      },
    });
  } else if (roll < 0.93) {
    feature = "overflow";
    record = recordAgent(ctx, step, round, {
      ok: false,
      stop: { kind: "infra", cause: "overflow", details: "context window" },
      outcome: undefined,
    });
  } else {
    feature = "containment";
    record = recordAgent(ctx, step, round, {
      tree: `tree-c-${ctx.sim.seq}`,
      cause: { kind: "containment", detail: "edited the shared checkout" },
      outcome: outcomeBase("implemented"),
    });
  }
  ctx.sim.lastCrashStep = undefined;
  return { record, feature };
}

function generateAgentRecord(
  ctx: Ctx,
  step: string,
  round: number,
): StepRecord {
  const meta = ctx.meta.steps.find((s) => s.id === step);
  if (!meta)
    throw new Error(
      `simulator: real phase ${JSON.stringify(step)} is not an agent step of ${ctx.flow}`,
    );
  const failure = maybeFailure(ctx, step, round, meta.kind);
  if (failure) {
    countFeature(ctx, `turn.${meta.kind}.${failure.feature}`);
    return failure.record;
  }
  if (meta.kind === "productive") {
    // A cleanliness revision turn always carries a summary just as the
    // kernel's author fix does; avoid random failure noise on that turn.
    if (ctx.rng() < 0.06) {
      countFeature(ctx, "turn.productive.upscope");
      const tree = `tree-p-${ctx.sim.seq}`;
      ctx.sim.simTree = tree;
      return recordAgent(ctx, step, round, {
        tree,
        commit: `commit-${ctx.sim.seq}`,
        base: "base-0",
        outcome: { ...outcomeBase(`implemented with follow-up #${ctx.sim.seq}`), status: "upscope" },
      });
    }
    if (ctx.rng() < 0.03) {
      countFeature(ctx, "turn.productive.no-outcome");
      return recordAgent(ctx, step, round, { outcome: undefined });
    }
    const tree = `tree-p-${ctx.sim.seq}`;
    ctx.sim.simTree = tree;
    countFeature(ctx, "turn.productive.done");
    return recordAgent(ctx, step, round, {
      tree,
      commit: `commit-${ctx.sim.seq}`,
      base: "base-0",
      outcome: outcomeBase(`implemented #${ctx.sim.seq}`),
    });
  }
  if (meta.kind === "qa") {
    const roll = ctx.rng();
    if (roll < 0.68) {
      countFeature(ctx, "turn.qa.accept");
      const tree = `tree-qa-${ctx.sim.seq}`;
      ctx.sim.simTree = tree;
      return recordAgent(ctx, step, round, {
        tree,
        outcome: {
          ...outcomeBase(`qa accepted #${ctx.sim.seq}`),
          qa: { verdict: "accept", findings: [] },
        } as AnyOutcome,
      });
    }
    if (roll < 0.92) {
      countFeature(ctx, "turn.qa.changes");
      const tree = `tree-qac-${ctx.sim.seq}`;
      ctx.sim.simTree = tree;
      return recordAgent(ctx, step, round, {
        tree,
        outcome: {
          ...outcomeBase(`1. task.txt:1 needs v2 #${ctx.sim.seq}`),
          qa: {
            verdict: "changes",
            findings: ["task.txt:1 needs v2"],
          },
        } as AnyOutcome,
      });
    }
    if (roll < 0.96) {
      countFeature(ctx, "turn.qa.changes-no-findings");
      return recordAgent(ctx, step, round, {
        tree: `tree-qac-${ctx.sim.seq}`,
        outcome: {
          ...outcomeBase(`1. task.txt:1 needs v2 #${ctx.sim.seq}`),
          qa: { verdict: "changes", findings: [] },
        } as AnyOutcome,
      });
    }
    countFeature(ctx, "turn.qa.invalid-verdict");
    return recordAgent(ctx, step, round, {
      tree: `tree-qai-${ctx.sim.seq}`,
      outcome: outcomeBase(`qa delivered no verdict #${ctx.sim.seq}`),
    });
  }
  if (meta.kind === "review" || meta.kind === "adjudicate") {
    const roll = ctx.rng();
    const base = meta.kind === "review" ? "review" : "adjudicate";
    if (roll < 0.36) {
      countFeature(ctx, `turn.${base}.approve`);
      return recordAgent(ctx, step, round, {
        tree: `tree-v-${ctx.sim.seq}`,
        outcome: { ...outcomeBase(`${base} approved #${ctx.sim.seq}`), verdict: "approve" },
      });
    }
    if (roll < 0.74) {
      countFeature(ctx, `turn.${base}.changes`);
      return recordAgent(ctx, step, round, {
        tree: `tree-v-${ctx.sim.seq}`,
        outcome: {
          ...outcomeBase(`1. task.txt:1 needs v2 #${ctx.sim.seq}`),
          verdict: "changes",
          findings: ["task.txt:1 needs v2"],
        },
      });
    }
    if (roll < 0.95) {
      countFeature(ctx, `turn.${base}.reject`);
      return recordAgent(ctx, step, round, {
        tree: `tree-v-${ctx.sim.seq}`,
        outcome: { ...outcomeBase(`${base} rejected #${ctx.sim.seq}`), verdict: "reject" },
      });
    }
    countFeature(ctx, `turn.${base}.missing-verdict`);
    return recordAgent(ctx, step, round, {
      tree: `tree-v-${ctx.sim.seq}`,
      outcome: outcomeBase(`${base} delivered no verdict #${ctx.sim.seq}`),
    });
  }
  throw new Error(`unexpected step kind ${meta.kind}`);
}

function generateChecksRecord(ctx: Ctx, round: number): StepRecord {
  const rng = ctx.rng;
  if (ctx.sim.lastCrashStep === "checks" && rng() < 0.55) {
    ctx.sim.lastCrashStep = "checks";
    countFeature(ctx, "checks.crash-second");
    return recordScript(ctx, "checks", round, {
      ok: false,
      outcome: undefined,
      stop: { kind: "infra", cause: "timeout", details: "gates timed out" },
    });
  }
  const roll = rng();
  ctx.sim.lastCrashStep = undefined;
  if (roll < 0.55) {
    countFeature(ctx, "checks.green");
    ctx.sim.lastGreenTree = ctx.sim.simTree;
    return recordScript(ctx, "checks", round, {
      ok: true,
      checks: [],
      tree: ctx.sim.simTree,
    });
  }
  if (roll < 0.83) {
    countFeature(ctx, "checks.red");
    return recordScript(ctx, "checks", round, {
      ok: false,
      checks: [
        {
          name: "unit",
          ok: false,
          summary: "exit 1",
          output: "boom",
          fingerprint: "unit",
        },
      ],
    });
  }
  if (roll < 0.88) {
    countFeature(ctx, "checks.infra-red");
    return recordScript(ctx, "checks", round, {
      ok: false,
      checks: [
        {
          name: "typecheck",
          ok: false,
          summary: "exit 127",
          output: "",
          fingerprint: "typecheck",
        },
      ],
    });
  }
  if (roll < 0.94) {
    const sealed = rng() < 0.25;
    if (sealed) countFeature(ctx, "checks.recovery-sealed");
    else {
      countFeature(ctx, "checks.crash");
      ctx.sim.lastCrashStep = "checks";
    }
    return recordScript(ctx, "checks", round, {
      ok: false,
      outcome: undefined,
      stop: { kind: "infra", cause: "crash", details: "gates worker died" },
      ...(sealed
        ? {
            orphan: {
              reason: "record left unended by a dead launch",
              closedBy: "recovery" as const,
              checkedAt: new Date(0).toISOString(),
            },
          }
        : {}),
    });
  }
  countFeature(ctx, "checks.cleanliness-red");
  return recordScript(ctx, "checks", round, {
    ok: false,
    checks: [
      {
        name: "cleanliness",
        ok: false,
        summary: "exit 1",
        output: ctx.sim.cleanlinessLine,
        fingerprint: "cleanliness",
      },
    ],
  });
}

function generateMergeRecord(ctx: Ctx, round: number): StepRecord {
  const roll = ctx.rng();
  if (roll < 0.32) {
    countFeature(ctx, "merge.ok");
    return recordScript(ctx, "merge", round, {
      ok: true,
      commit: `commit-merge-${ctx.sim.seq}`,
    });
  }
  if (roll < 0.59) {
    countFeature(ctx, "merge.gates");
    return recordScript(ctx, "merge", round, {
      ok: false,
      cause: { kind: "gates", detail: "unit" },
      checks: [
        {
          name: "unit",
          ok: false,
          summary: "exit 1",
          output: "boom",
          fingerprint: "unit",
        },
      ],
    });
  }
  if (roll < 0.86) {
    countFeature(ctx, "merge.conflict");
    return recordScript(ctx, "merge", round, {
      ok: false,
      cause: { kind: "conflict", detail: "plan.md" },
    });
  }
  if (roll < 0.93) {
    const kind = pick(ctx.rng, ["no-progress", "merge-failed"] as const);
    countFeature(ctx, `merge.${kind}`);
    return recordScript(ctx, "merge", round, {
      ok: false,
      cause: { kind, detail: "landing refused" },
    });
  }
  if (roll < 0.97) {
    countFeature(ctx, "merge.infra");
    return recordScript(ctx, "merge", round, {
      ok: false,
      stop: { kind: "infra", cause: "quota" },
      outcome: undefined,
    });
  }
  countFeature(ctx, "merge.other-failure");
  return recordScript(ctx, "merge", round, {
    ok: false,
    cause: { kind: "stuck", detail: "unknown landing failure" },
  });
}

function generateResolveRecord(ctx: Ctx, round: number): StepRecord {
  const outside = ctx.rng() < 0.3 ? ["src/new.ts"] : [];
  if (outside.length > 0) countFeature(ctx, "resolve.outside");
  else countFeature(ctx, "resolve.empty");
  return recordAgent(ctx, "resolve", round, {
    tree: `tree-res-${ctx.sim.seq}`,
    commit: `commit-res-${ctx.sim.seq}`,
    outside,
    outcome: outcomeBase("resolved the merge conflict"),
  });
}

function generateDecideRecord(ctx: Ctx, round: number): StepRecord {
  const rng = ctx.rng;
  const failureRoll = rng();
  if (ctx.sim.lastCrashStep === "decide" && rng() < 0.55) {
    countFeature(ctx, "decide.crash-second");
    ctx.sim.lastCrashStep = "decide";
    return recordAgent(ctx, "decide", round, {
      ok: false,
      outcome: undefined,
      stop: { kind: "infra", cause: "timeout", details: "decider timed out" },
    });
  }
  ctx.sim.lastCrashStep = undefined;
  if (failureRoll < 0.05) {
    countFeature(ctx, "decide.refused");
    return recordAgent(ctx, "decide", round, {
      ok: false,
      stop: { kind: "refusal", details: "decider declined" },
      outcome: undefined,
    });
  }
  if (failureRoll < 0.09) {
    countFeature(ctx, "decide.blocked");
    return recordAgent(ctx, "decide", round, {
      outcome: { ...outcomeBase("decider blocked"), status: "blocked" },
    });
  }
  if (failureRoll < 0.12) {
    countFeature(ctx, "decide.failed");
    return recordAgent(ctx, "decide", round, {
      outcome: { ...outcomeBase("decider failed"), status: "failed" },
    });
  }
  if (failureRoll < 0.15) {
    countFeature(ctx, "decide.truncated");
    return recordAgent(ctx, "decide", round, {
      stop: { kind: "truncated", cause: "turn-limit" },
      outcome: undefined,
    });
  }
  if (failureRoll < 0.17) {
    countFeature(ctx, "decide.cancelled");
    return recordAgent(ctx, "decide", round, {
      stop: { kind: "cancelled" },
      outcome: undefined,
    });
  }
  if (failureRoll < 0.19) {
    countFeature(ctx, "decide.infra-free");
    return recordAgent(ctx, "decide", round, {
      stop: { kind: "infra", cause: "quota" },
      outcome: undefined,
    });
  }
  if (failureRoll < 0.23) {
    countFeature(ctx, "decide.crash");
    ctx.sim.lastCrashStep = "decide";
    return recordAgent(ctx, "decide", round, {
      ok: false,
      stop: { kind: "infra", cause: "crash", details: "decider crashed" },
      outcome: undefined,
    });
  }
  if (failureRoll < 0.25) {
    countFeature(ctx, "decide.recovery-sealed");
    return recordAgent(ctx, "decide", round, {
      ok: false,
      stop: { kind: "infra", cause: "crash", details: "dead launch" },
      outcome: undefined,
      orphan: {
        reason: "record left unended by a dead launch",
        closedBy: "recovery",
        checkedAt: new Date(0).toISOString(),
      },
    });
  }
  if (failureRoll < 0.27) {
    countFeature(ctx, "decide.overflow");
    return recordAgent(ctx, "decide", round, {
      ok: false,
      stop: { kind: "infra", cause: "overflow", details: "decider overflow" },
      outcome: undefined,
    });
  }
  const roll = rng();
  if (roll < 0.35) {
    countFeature(ctx, "decide.approve");
    return recordAgent(ctx, "decide", round, {
      tree: ctx.sim.simTree,
      outcome: { ...outcomeBase("decided approve"), verdict: "approve" },
    });
  }
  if (roll < 0.66) {
    countFeature(ctx, "decide.changes");
    return recordAgent(ctx, "decide", round, {
      tree: ctx.sim.simTree,
      outcome: { ...outcomeBase("decided changes"), verdict: "changes" },
    });
  }
  if (roll < 0.86) {
    countFeature(ctx, "decide.reject");
    return recordAgent(ctx, "decide", round, {
      tree: ctx.sim.simTree,
      outcome: { ...outcomeBase("decided reject"), verdict: "reject" },
    });
  }
  if (roll < 0.93) {
    countFeature(ctx, "decide.invalid-verdict");
    return recordAgent(ctx, "decide", round, {
      tree: ctx.sim.simTree,
      outcome: outcomeBase("decider delivered no verdict"),
    });
  }
  countFeature(ctx, "decide.no-outcome");
  return recordAgent(ctx, "decide", round, {
    tree: ctx.sim.simTree,
    outcome: undefined,
  });
}

function generateFinishRecord(ctx: Ctx, round: number): StepRecord {
  countFeature(ctx, "finish.ok");
  return recordScript(ctx, "finish", round, {
    ok: true,
    commit: `commit-finish-${ctx.sim.seq}`,
  });
}

function generateSyncConflict(ctx: Ctx, round: number): StepRecord {
  countFeature(ctx, "sync.conflict");
  return recordScript(ctx, "sync", round, {
    ok: false,
    cause: { kind: "base-conflict", detail: "plan.md" },
  });
}

function generateBaseAdvance(ctx: Ctx, round: number): StepRecord {
  countFeature(ctx, "base-advance");
  return recordScript(ctx, "base-advance", round, {
    ok: true,
    tree: `tree-adv-${ctx.sim.seq}`,
    headTree: `tree-head-${ctx.sim.seq}`,
  });
}

function generateCommitRecord(ctx: Ctx, round: number): StepRecord {
  countFeature(ctx, "commit");
  return recordScript(ctx, "commit", round, {
    ok: true,
    tree: ctx.sim.simTree,
    commit: `commit-mech-${ctx.sim.seq}`,
  });
}

export function runDifferential(
  options: DifferentialOptions,
): DifferentialReport {
  const { flows, kinds } = loadPackageFlows();
  const flowNames =
    options.flowNames ?? [
      "implement-review",
      "just-implement",
      "spike",
      "fact-find",
      "analysis",
      "poc",
      "computer-use",
      "noqa",
    ];
  const report: DifferentialReport = {
    runsPerFlow: options.runsPerFlow,
    maxRecords: options.maxRecords,
    flows: flowNames,
    runs: 0,
    recordsCompared: 0,
    mismatches: [],
    mismatchCount: 0,
    features: {},
    byFlow: {},
  };
  const maxMismatches = options.stopAfterMismatches ?? 10;
  let seedCounter = options.seed;
  for (const flowName of flowNames) {
    const flow = flows[flowName];
    if (!flow) throw new Error(`flow ${flowName} not in package config`);
    const kindInfo = kinds[flowName] ?? {
      kind: "development" as TaskKind,
      nogit: false,
      type: flowName,
    };
    const meta = buildFlowMeta(flow);
    const flowStats = { runs: 0, recordsCompared: 0, mismatchCount: 0 };
    for (let run = 0; run < options.runsPerFlow; run += 1) {
      seedCounter += 1;
      const rng = mulberry32(seedCounter * 2654435761);
      const taskFile = task("a", {
        flow: flowName,
        kind: kindInfo.kind,
        ...(kindInfo.nogit ? { nogit: true } : {}),
        type: kindInfo.type,
      }) as TaskFile;
      const ctx: Ctx = {
        flow: flowName,
        flowDef: flow,
        task: taskFile,
        rng,
        meta,
        stats: report.features,
        sim: {
          seq: 1,
          simTree: "tree-0",
          cleanlinessLine: "finding-line-1",
        },
      };
      const records: StepRecord[] = [];
      const session = createFoldSession(taskFile, flow);
      let real = reduceTask(taskFile, records, flow);
      let recordIndex = 0;

      const append = (record: StepRecord, opts?: { skipCompare?: boolean }) => {
        records.push(record);
        recordIndex += 1;
        const fold = session.send(record);
        real = reduceTask(taskFile, records, flow);
        report.recordsCompared += 1;
        flowStats.recordsCompared += 1;
        const realSummary = summarizeReal(real);
        if (!opts?.skipCompare && !summariesEqual(realSummary, fold)) {
          report.mismatchCount += 1;
          flowStats.mismatchCount += 1;
          if (report.mismatches.length < maxMismatches) {
            report.mismatches.push({
              flow: flowName,
              run,
              recordIndex,
              records: records.map((r) => ({ ...r })),
              real: realSummary,
              fold,
              machineState: session.snapshot().value,
            });
          }
        }
      };

      let guard = 0;
      while (records.length < options.maxRecords && guard < 200) {
        guard += 1;
        if (real.phase === "done" || real.phase === "parked") break;
        const round = real.round;
        const phase = real.phase;
        // Optional inert mechanical/context records.
        if (
          (phase === "checks" ||
            meta.steps.some((s) => s.id === phase)) &&
          rng() < 0.025
        ) {
          append(generateBaseAdvance(ctx, round));
          if (real.phase === "done" || real.phase === "parked") break;
          continue;
        }
        const stepMeta = meta.steps.find((s) => s.id === phase);
        const verdictStep =
          stepMeta !== undefined &&
          (stepMeta.kind === "qa" ||
            stepMeta.kind === "review" ||
            stepMeta.kind === "adjudicate");
        if ((verdictStep || phase === "checks") && rng() < 0.03) {
          append(generateSyncConflict(ctx, round));
          if (real.phase === "done" || real.phase === "parked") break;
          continue;
        }

        let record: StepRecord;
        let isAgentTurn = false;
        if (phase === "finish") {
          record = generateFinishRecord(ctx, round);
        } else if (phase === "checks") {
          record = generateChecksRecord(ctx, round);
        } else if (phase === "merge") {
          record = generateMergeRecord(ctx, round);
        } else if (phase === "resolve") {
          record = generateResolveRecord(ctx, round);
          isAgentTurn = true;
        } else if (phase === "decide") {
          record = generateDecideRecord(ctx, round);
          isAgentTurn = true;
        } else if (stepMeta !== undefined) {
          record = generateAgentRecord(ctx, phase, round);
          isAgentTurn = true;
        } else {
          throw new Error(
            `simulator: unknown real phase ${JSON.stringify(phase)} for flow ${flowName}`,
          );
        }
        append(record);
        if (
          isAgentTurn &&
          real.phase !== "parked" &&
          real.phase !== "done"
        ) {
          append(generateCommitRecord(ctx, round));
        }
      }
      report.runs += 1;
      flowStats.runs += 1;
    }
    report.byFlow[flowName] = flowStats;
  }
  return report;
}

export function runDefaultReport(seed = 20261218): DifferentialReport {
  const keyFlows = ["implement-review", "just-implement", "spike"];
  const otherFlows = [
    "fact-find",
    "analysis",
    "poc",
    "computer-use",
    "noqa",
  ];
  const maxRecords = 40;
  const primary = runDifferential({
    runsPerFlow: 2000,
    maxRecords,
    seed,
    flowNames: keyFlows,
  });
  const secondary = runDifferential({
    runsPerFlow: 200,
    maxRecords,
    seed: seed + 1000003,
    flowNames: otherFlows,
  });

  const features: FeatureCounts = { ...primary.features };
  for (const [name, count] of Object.entries(secondary.features)) {
    features[name] = (features[name] ?? 0) + count;
  }

  const byFlow: DifferentialReport["byFlow"] = {};
  for (const report of [primary, secondary]) {
    for (const [flowName, stats] of Object.entries(report.byFlow)) {
      const existing = byFlow[flowName];
      byFlow[flowName] = existing
        ? {
            runs: existing.runs + stats.runs,
            recordsCompared:
              existing.recordsCompared + stats.recordsCompared,
            mismatchCount: existing.mismatchCount + stats.mismatchCount,
          }
        : { ...stats };
    }
  }

  return {
    runsPerFlow: primary.runsPerFlow,
    maxRecords,
    flows: [...keyFlows, ...otherFlows],
    runs: primary.runs + secondary.runs,
    recordsCompared: primary.recordsCompared + secondary.recordsCompared,
    mismatches: [...primary.mismatches, ...secondary.mismatches],
    mismatchCount: primary.mismatchCount + secondary.mismatchCount,
    features,
    byFlow,
  };
}
