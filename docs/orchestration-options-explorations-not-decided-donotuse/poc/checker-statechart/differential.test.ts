import { describe, expect, it } from "bun:test";

import {
  checkRoutedDetails,
  countedRecord as classifierCounted,
  foldRecord,
  outputsOf,
  recoverySealedCrash as classifierSealed,
  scopeArchitect,
  startScope,
  summonsArchitectAt,
  type CheckerOutputs,
  type Scope,
  type ScopeSnapshot,
} from "./checkerWindow.ts";

import { isCountedRecord, isRecoverySealedCrash } from "../../../../plugins/software-factory/src/kernel/cause.ts";
import {
  consultGate,
  planChecksSinceConsult,
} from "../../../../plugins/software-factory/src/kernel/plan-check.ts";
import {
  checksSinceConsultRouted,
  nextCheckerRound,
  planCheckRouted,
} from "../../../../plugins/software-factory/src/kernel/boundary-checker.ts";
import { planCheckSummonsArchitect } from "../../../../plugins/software-factory/src/kernel/resume.ts";
import type { PlanCheckVerdict, StepRecord } from "../../../../plugins/software-factory/src/kernel/types.js";

const GOAL: Scope = { kind: "goal" };
const ALPHA: Scope = { kind: "epic", epic: "alpha" };
const BETA: Scope = { kind: "epic", epic: "beta" };
const ITERATIONS = [1, 2, 3] as const;

const ORPHAN = {
  reason: "record left unended by a dead launch",
  closedBy: "recovery" as const,
  checkedAt: "2026-12-18T13:01:41.327Z",
};

function render(value: unknown): string {
  if (value === undefined) return "undefined";
  return JSON.stringify(value);
}

function done(patch: Record<string, unknown> = {}) {
  return {
    status: "done",
    summary: "ok",
    concerns: [],
    forward: [],
    ...patch,
  };
}

function planCheckReport(
  verdict: PlanCheckVerdict | undefined,
  followUps: Array<{ kind: string; slug: string; reason: string }> = [],
) {
  return {
    verdict,
    evidence: [],
    followUps,
    concerns: [],
  };
}

type Verdict = "progress" | "architect";

function seqRecord(seq: number, patch: Record<string, unknown>): StepRecord {
  return {
    seq,
    iteration: 1,
    slug: "a",
    step: "implement",
    round: 1,
    actor: "agent",
    startedAt: new Date(seq * 1000).toISOString(),
    endedAt: new Date(seq * 1000 + 500).toISOString(),
    ...patch,
  } as unknown as StepRecord;
}

function planCheckRecord(
  seq: number,
  opts: {
    iteration?: number;
    architect?: string;
    verdict?: Verdict;
    followUps?: Array<{ kind: string; slug: string; reason: string }>;
    outcomeKind?: "report" | "no-plancheck" | "none";
    actor?: "agent" | "script";
    reported?: boolean;
    sealed?: boolean;
    ended?: boolean;
    ok?: boolean;
  } = {},
): StepRecord {
  const patch: Record<string, unknown> = {
    iteration: opts.iteration ?? 1,
    step: "plancheck",
    actor: opts.actor ?? "agent",
    round: 1,
  };
  if (opts.architect !== undefined) patch.architect = opts.architect;
  if (opts.sealed === true) {
    patch.ok = false;
    patch.stop = { kind: "infra", cause: "crash" };
    patch.orphan = ORPHAN;
  }
  if (opts.ok !== undefined) patch.ok = opts.ok;
  if (opts.ended === false) patch.endedAt = undefined;
  if (opts.outcomeKind === "none") {
    // no outcome
  } else if (opts.outcomeKind === "no-plancheck") {
    patch.outcome = done({ summary: "no plan check report" });
  } else {
    patch.outcome = done({
      summary: "plan check",
      planCheck: planCheckReport(opts.verdict, opts.followUps ?? []),
    });
  }
  return seqRecord(seq, patch);
}

function routesRecord(
  seq: number,
  opts: {
    iteration?: number;
    entries?: Array<{ slug: string; action: "continue" | "leave"; reason: string }>;
    findings?: string[];
    ok?: boolean;
    actor?: "script" | "agent";
    ended?: boolean;
  } = {},
): StepRecord {
  const patch: Record<string, unknown> = {
    iteration: opts.iteration ?? 1,
    step: "plan-check-routes",
    actor: opts.actor ?? "script",
    round: 1,
    ok: opts.ok ?? (opts.entries !== undefined || opts.findings !== undefined),
  };
  if (opts.entries !== undefined) {
    patch.outcome = done({
      summary: "plan-check routes",
      planCheckRoutes: opts.entries,
    });
  }
  if (opts.findings !== undefined) patch.planCheckFindings = opts.findings;
  if (patch.ok === false) {
    patch.cause = {
      kind: "invalid-outcome",
      detail: "plan-check PM ladder exhausted",
    };
  }
  if (opts.ended === false) patch.endedAt = undefined;
  return seqRecord(seq, patch);
}

function consultRecord(
  seq: number,
  opts: {
    step?: "architect" | "subarchitect";
    iteration?: number;
    architect?: string;
    actor?: "agent" | "script";
    sealed?: boolean;
    ended?: boolean;
  } = {},
): StepRecord {
  const patch: Record<string, unknown> = {
    iteration: opts.iteration ?? 1,
    step: opts.step ?? "architect",
    actor: opts.actor ?? "agent",
    round: 1,
  };
  if (opts.architect !== undefined) patch.architect = opts.architect;
  if (opts.sealed === true) {
    patch.ok = false;
    patch.stop = { kind: "infra", cause: "crash" };
    patch.orphan = ORPHAN;
  }
  if (opts.ended === false) patch.endedAt = undefined;
  patch.outcome = done({ summary: "consulted", decision: "continue" });
  return seqRecord(seq, patch);
}

// ---------------------------------------------------------------------------
// Parity harness
// ---------------------------------------------------------------------------

class ParityTracker {
  comparisons = 0;
  mismatches: string[] = [];

  constructor(readonly label: string) {}

  compare(
    actual: unknown,
    expected: unknown,
    field: string,
    details: string,
  ): void {
    this.comparisons++;
    if (Object.is(actual, expected)) return;
    if (this.mismatches.length < 25) {
      this.mismatches.push(
        `${this.label} ${field} mismatch (${details}): expected=${render(expected)} actual=${render(actual)}`,
      );
    } else if (this.mismatches.length === 25) {
      this.mismatches.push(`${this.label}: further mismatches suppressed`);
    }
  }
}

function describeScope(scope: Scope): string {
  return scope.kind === "goal" ? "goal" : `epic:${scope.epic}`;
}

function assertParity(
  tracker: ParityTracker,
  prefix: readonly StepRecord[],
  bySeq: ReadonlyMap<number, StepRecord>,
  scope: Scope,
  bound: number,
  snapshot: ScopeSnapshot,
  details: string,
): void {
  const output = outputsOf(snapshot.context);
  const architect = scopeArchitect(scope);
  const scopeOpt = architect !== undefined ? { architect } : {};
  const realChecks = planChecksSinceConsult(prefix, architect);
  const realGateTrue = consultGate({
    plan: true,
    records: prefix as StepRecord[],
    bound,
    ...scopeOpt,
  });
  const realGateFalse = consultGate({
    plan: false,
    records: prefix as StepRecord[],
    bound,
    ...scopeOpt,
  });

  tracker.compare(output.checksUsed, realChecks.length, "checksUsed", details);
  tracker.compare(
    output.nextRound,
    nextCheckerRound(prefix, architect),
    "nextRound",
    details,
  );
  tracker.compare(
    output.routedSinceConsult,
    checksSinceConsultRouted(prefix, architect),
    "routedSinceConsult",
    details,
  );
  tracker.compare(
    output.budgetSpent,
    realChecks.length >= bound,
    "budgetSpent",
    details,
  );
  tracker.compare(
    output.gateWithPlan,
    realGateTrue,
    "gateWithPlan",
    details,
  );
  tracker.compare(
    output.gateWithoutPlan,
    realGateFalse,
    "gateWithoutPlan",
    details,
  );

  const routedDetails = checkRoutedDetails(snapshot.context);
  tracker.compare(
    routedDetails.length,
    realChecks.length,
    "retainedChecks",
    details,
  );
  const count = Math.max(routedDetails.length, realChecks.length);
  for (let index = 0; index < count; index++) {
    const detail = routedDetails[index];
    const real = realChecks[index];
    tracker.compare(
      detail?.seq ?? null,
      real?.seq ?? null,
      `retainedCheckSeq[${index}]`,
      details,
    );
    if (detail === undefined || real === undefined) continue;
    const realRecord = bySeq.get(real.seq);
    if (realRecord === undefined) {
      tracker.compare(
        "missing-record",
        "present",
        `planCheckRouted[${real.seq}]`,
        details,
      );
      continue;
    }
    tracker.compare(
      detail.routed,
      planCheckRouted(prefix as StepRecord[], realRecord),
      `planCheckRouted[${real.seq}]`,
      details,
    );
  }

  if (scope.kind === "goal") {
    for (const iteration of ITERATIONS) {
      tracker.compare(
        summonsArchitectAt(snapshot.context, iteration),
        planCheckSummonsArchitect(prefix as StepRecord[], iteration),
        `summonsArchitect[${iteration}]`,
        details,
      );
    }
  }

  tracker.compare(
    snapshot.value === "referred",
    output.routedSinceConsult,
    "stateMatchesRouted",
    details,
  );
  tracker.compare(
    output.routedSinceConsult
      ? typeof output.routedReason === "string" && output.routedReason.length > 0
      : output.routedReason === undefined,
    true,
    "routedReasonConsistent",
    details,
  );
}

// ---------------------------------------------------------------------------
// Seeded random record generator
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const GENERATED_SLUGS = ["alpha", "beta", "a", "b", "alpha.fix"] as const;
const FOLLOW_UP_KINDS = [
  "amend",
  "cancel",
  "replace",
  "split",
  "missing-dep",
  "unmerged",
  "new",
] as const;

function generateSequence(seed: number, length: number): StepRecord[] {
  const rng = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(rng() * items.length)]!;
  const chance = (probability: number): boolean => rng() < probability;
  const records: StepRecord[] = [];

  for (let index = 0; index < length; index++) {
    const seq = index + 1;
    const iteration = pick([1, 1, 2, 2, 3]);
    const roll = rng();

    if (roll < 0.38) {
      // Agent plan-checker turn: goal, one of two epics, or a foreign scope.
      const scopeChoice = pick([
        "goal",
        "goal",
        "alpha",
        "beta",
        "alpha",
        "gamma",
      ]);
      const verdictRoll = rng();
      const verdict: Verdict | undefined =
        verdictRoll < 0.55
          ? "progress"
          : verdictRoll < 0.8
            ? "architect"
            : undefined;
      const followUps =
        verdict === "progress" && chance(0.55)
          ? Array.from({ length: 1 + Math.floor(rng() * 2) }, () => ({
              kind: pick(FOLLOW_UP_KINDS),
              slug: pick(GENERATED_SLUGS),
              reason: "generated follow-up",
            }))
          : [];
      const sealed = chance(0.12);
      const unended = !sealed && chance(0.1);
      const omitPlanCheck =
        verdict === undefined && chance(0.35);
      records.push(
        planCheckRecord(seq, {
          iteration,
          ...(scopeChoice === "goal" ? {} : { architect: scopeChoice }),
          verdict,
          followUps,
          outcomeKind: omitPlanCheck
            ? chance(0.5)
              ? "none"
              : "no-plancheck"
            : "report",
          sealed,
          ended: !unended,
        }),
      );
    } else if (roll < 0.43) {
      // Script plan-checker turn (ignored by all scopes).
      records.push(
        planCheckRecord(seq, {
          iteration,
          actor: "script",
          verdict: chance(0.5) ? "progress" : "architect",
        }),
      );
    } else if (roll < 0.68) {
      // Routes record: accepted routes, baseline findings, or a failed ladder.
      const kindRoll = rng();
      const acceptedEntries = Array.from(
        { length: 1 + Math.floor(rng() * 2) },
        () => ({
          slug: pick(GENERATED_SLUGS),
          action: (chance(0.5) ? "leave" : "continue") as
            | "leave"
            | "continue",
          reason: "generated route",
        }),
      );
      if (kindRoll < 0.5) {
        records.push(
          routesRecord(seq, {
            iteration,
            entries: chance(0.1) ? [] : acceptedEntries,
            actor: chance(0.8) ? "script" : "agent",
            ended: !chance(0.1),
          }),
        );
      } else if (kindRoll < 0.72) {
        records.push(
          routesRecord(seq, {
            iteration,
            entries: chance(0.7) ? acceptedEntries : undefined,
            findings: [`baseline finding ${1 + Math.floor(rng() * 3)}`],
            actor: chance(0.8) ? "script" : "agent",
            ended: !chance(0.1),
          }),
        );
      } else {
        records.push(
          routesRecord(seq, {
            iteration,
            entries: undefined,
            ok: false,
            actor: chance(0.8) ? "script" : "agent",
            ended: !chance(0.1),
          }),
        );
      }
    } else if (roll < 0.79) {
      // Goal consult candidates: counted architect, script, unended, sealed.
      const variant = rng();
      records.push(
        consultRecord(seq, {
          iteration,
          ...(variant < 0.12
            ? { sealed: true, ended: chance(0.5) }
            : variant < 0.22
              ? { ended: false }
              : variant < 0.32
                ? { actor: "script" }
                : chance(0.2)
                  ? { architect: "main" }
                  : {}),
        }),
      );
    } else if (roll < 0.87) {
      // Subarchitect consults: matching epic, other epic, or missing architect.
      const variant = rng();
      const architect = pick(["alpha", "beta", "gamma", undefined]);
      records.push(
        consultRecord(seq, {
          iteration,
          step: "subarchitect",
          ...(architect !== undefined ? { architect } : {}),
          ...(variant < 0.1
            ? { sealed: true, ended: chance(0.5) }
            : variant < 0.2
              ? { ended: false }
              : variant < 0.3
                ? { actor: "script" }
                : {}),
        }),
      );
    } else {
      // Noise records the fold must ignore.
      records.push(
        seqRecord(seq, {
          iteration,
          step: pick(["implement", "review", "pm", "checks", "steer-routes"]),
          actor: chance(0.7) ? "agent" : "script",
          ...(chance(0.2) ? { endedAt: undefined } : {}),
        }),
      );
    }
  }
  return records;
}

function coverageOf(record: StepRecord): Record<string, number> {
  const counts: Record<string, number> = {};
  const bump = (key: string) => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  bump(`step:${record.step}`);
  if (record.step === "plancheck" && record.actor === "agent") {
    bump("plancheckAgent");
    if (classifierSealed(record)) bump("sealedPlancheck");
    if (record.endedAt === undefined) bump("unendedPlancheck");
    if (record.architect === undefined) bump("plancheckGoal");
    else bump("plancheckEpic");
    const planCheck = record.outcome?.planCheck;
    for (const followUp of planCheck?.followUps ?? []) {
      bump(`followUpKind:${followUp.kind}`);
    }
    if (!classifierSealed(record) && record.endedAt !== undefined) {
      if (planCheck?.verdict === "progress") {
        if (planCheck.followUps.length === 0) bump("progressNoFollowUps");
        else bump("progressWithFollowUps");
      } else if (planCheck?.verdict === "architect") {
        bump("architectVerdict");
      } else {
        bump("noVerdict");
      }
    }
  }
  if (record.step === "plan-check-routes" && record.endedAt !== undefined) {
    bump("routesEnded");
    if (record.outcome?.planCheckRoutes !== undefined) bump("routesAccepted");
    for (const entry of record.outcome?.planCheckRoutes ?? []) {
      bump(`routeAction:${entry.action}`);
    }
    if ((record.planCheckFindings?.length ?? 0) > 0) bump("routesWithFindings");
    if (record.outcome?.planCheckRoutes === undefined) bump("routesFailed");
  }
  if (record.step === "architect" && record.actor === "agent") {
    bump("architectAgent");
    if (classifierCounted(record)) bump("countedArchitect");
  }
  if (
    record.step === "subarchitect" &&
    record.actor === "agent" &&
    classifierCounted(record) &&
    (record.architect === "alpha" || record.architect === "beta")
  ) {
    bump("countedMatchingSubarchitect");
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Differential test
// ---------------------------------------------------------------------------

const SEQUENCES = 120;
const RECORDS_PER_SEQUENCE = 30;
const SCOPES: Scope[] = [GOAL, ALPHA, BETA];

describe("checkerWindow differential", () => {
  it("matches the real query functions after every record of seeded sequences", () => {
    const tracker = new ParityTracker("differential");
    const coverage: Record<string, number> = {};
    let recordsFolded = 0;
    let scopeFolds = 0;

    for (let seed = 1; seed <= SEQUENCES; seed++) {
      const bound = 1 + (seed % 3);
      const records = generateSequence(seed, RECORDS_PER_SEQUENCE);
      const snapshots = new Map<Scope, ScopeSnapshot>();
      for (const scope of SCOPES) snapshots.set(scope, startScope(scope, bound));

      const prefix: StepRecord[] = [];
      const bySeq = new Map<number, StepRecord>();
      for (let index = 0; index < records.length; index++) {
        const record = records[index]!;
        prefix.push(record);
        bySeq.set(record.seq, record);
        recordsFolded++;
        const recordCoverage = coverageOf(record);
        for (const [key, value] of Object.entries(recordCoverage)) {
          coverage[key] = (coverage[key] ?? 0) + value;
        }

        tracker.compare(
          classifierCounted(record),
          isCountedRecord(record),
          "classifierIsCountedRecord",
          `seed=${seed} record#${index} seq=${record.seq}`,
        );
        tracker.compare(
          classifierSealed(record),
          isRecoverySealedCrash(record),
          "classifierIsRecoverySealedCrash",
          `seed=${seed} record#${index} seq=${record.seq}`,
        );

        for (const scope of SCOPES) {
          const previous = snapshots.get(scope)!;
          const next = foldRecord(previous, record, scope);
          snapshots.set(scope, next);
          scopeFolds++;
          assertParity(
            tracker,
            prefix,
            bySeq,
            scope,
            bound,
            next,
            `seed=${seed} record#${index} seq=${record.seq} step=${record.step} scope=${describeScope(scope)}`,
          );
        }
      }
    }

    const sortedCoverage = Object.fromEntries(
      Object.entries(coverage).sort(([a], [b]) => a.localeCompare(b)),
    );
    console.log(
      `differential: ${SEQUENCES} seeded sequences x ${RECORDS_PER_SEQUENCE} records = ${recordsFolded} records, ${scopeFolds} scope-record folds, ${tracker.comparisons} comparisons, ${tracker.mismatches.length} mismatches`,
    );
    console.log(`differential coverage: ${JSON.stringify(sortedCoverage)}`);
    expect(tracker.mismatches).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Regression event sequences
// ---------------------------------------------------------------------------

interface ScopeSpec {
  key: string;
  scope: Scope;
  bound: number;
}

class ScenarioRun {
  prefix: StepRecord[] = [];
  bySeq = new Map<number, StepRecord>();
  private snapshots = new Map<string, { scope: Scope; bound: number; snap: ScopeSnapshot }>();

  constructor(
    readonly name: string,
    scopeSpecs: ScopeSpec[],
  ) {
    for (const spec of scopeSpecs) {
      this.snapshots.set(spec.key, {
        scope: spec.scope,
        bound: spec.bound,
        snap: startScope(spec.scope, spec.bound),
      });
    }
  }

  push(record: StepRecord): this {
    this.prefix.push(record);
    this.bySeq.set(record.seq, record);
    for (const entry of this.snapshots.values()) {
      entry.snap = foldRecord(entry.snap, record, entry.scope);
      assertParity(
        regression,
        this.prefix,
        this.bySeq,
        entry.scope,
        entry.bound,
        entry.snap,
        `${this.name} record#${this.prefix.length} seq=${record.seq} step=${record.step} scope=${describeScope(entry.scope)}`,
      );
    }
    return this;
  }

  pushAll(records: StepRecord[]): this {
    for (const record of records) this.push(record);
    return this;
  }

  outputs(key: string): CheckerOutputs {
    return outputsOf(this.snapshot(key).context);
  }

  snapshot(key: string): ScopeSnapshot {
    const entry = this.snapshots.get(key);
    if (entry === undefined) throw new Error(`unknown scope key ${key}`);
    return entry.snap;
  }

  context(key: string) {
    return this.snapshot(key).context;
  }
}

const regression = new ParityTracker("regression");
const expectationFailures: string[] = [];
let expectationCount = 0;
let scenarioCount = 0;

function expectThat(
  scenario: string,
  label: string,
  actual: unknown,
  expected: unknown,
): void {
  expectationCount++;
  if (Object.is(actual, expected)) return;
  expectationFailures.push(
    `${scenario} ${label}: expected=${render(expected)} actual=${render(actual)}`,
  );
}

function runScenario(
  name: string,
  scopeSpecs: ScopeSpec[],
  body: (run: ScenarioRun) => void,
): void {
  scenarioCount++;
  const beforeFailures =
    expectationFailures.length + regression.mismatches.length;
  const beforeExpectations = expectationCount;
  const beforeComparisons = regression.comparisons;
  const run = new ScenarioRun(name, scopeSpecs);
  body(run);
  const failed =
    expectationFailures.length + regression.mismatches.length > beforeFailures;
  console.log(
    `regression ${name}: ${failed ? "FAIL" : "ok"} (${run.prefix.length} records, ${expectationCount - beforeExpectations} expectations, ${regression.comparisons - beforeComparisons} parity comparisons)`,
  );
}

describe("checkerWindow regression event sequences", () => {
  it("encodes the listed test scenarios as record folds", () => {
    // 1. boundary-gate-sticky.test.ts: leave route then a clean fresh round.
    runScenario(
      "sticky-leave-after-clean-fresh-round",
      [{ key: "goal", scope: GOAL, bound: 5 }],
      (run) => {
        run.push(
          consultRecord(1, { iteration: 1 }),
        );
        expectThat(
          "sticky-leave",
          "goal after consult",
          run.outputs("goal").checksUsed,
          0,
        );
        run.push(
          planCheckRecord(2, {
            iteration: 1,
            verdict: "progress",
            followUps: [
              { kind: "amend", slug: "alpha", reason: "the brief is stale" },
            ],
          }),
        );
        expectThat(
          "sticky-leave",
          "after checker turn routed",
          run.outputs("goal").routedSinceConsult,
          true,
        );
        expectThat(
          "sticky-leave",
          "after checker turn gate",
          run.outputs("goal").gateWithPlan,
          "check",
        );
        run.push(
          routesRecord(3, {
            iteration: 1,
            actor: "script",
            entries: [
              { slug: "alpha", action: "leave", reason: "the brief is stale" },
            ],
          }),
        );
        expectThat(
          "sticky-leave",
          "after leave route routed",
          run.outputs("goal").routedSinceConsult,
          true,
        );
        expectThat(
          "sticky-leave",
          "after leave route reason",
          run.outputs("goal").routedReason,
          "leave route for alpha",
        );
        run.push(
          planCheckRecord(4, {
            iteration: 2,
            verdict: "progress",
            followUps: [],
          }),
        );
        expectThat(
          "sticky-leave",
          "checks used",
          run.outputs("goal").checksUsed,
          2,
        );
        expectThat(
          "sticky-leave",
          "next round",
          run.outputs("goal").nextRound,
          3,
        );
        expectThat(
          "sticky-leave",
          "sticky routed keeps",
          run.outputs("goal").routedSinceConsult,
          true,
        );
        expectThat(
          "sticky-leave",
          "consultGate allows check under bound 5",
          run.outputs("goal").gateWithPlan,
          "check",
        );
        expectThat(
          "sticky-leave",
          "sticky referral reaches boundary gate",
          run.outputs("goal").routedSinceConsult ||
            run.outputs("goal").gateWithPlan === "consult",
          true,
        );
        expectThat(
          "sticky-leave",
          "consultGate check under bound 5",
          consultGate({ plan: true, records: run.prefix, bound: 5 }),
          "check",
        );
        expectThat(
          "sticky-leave",
          "budget not spent",
          run.outputs("goal").budgetSpent,
          false,
        );
      },
    );

    // 2. boundary-gate-sticky.test.ts: PM ladder architect exit, all continued.
    runScenario(
      "sticky-baseline-findings-all-continued",
      [{ key: "goal", scope: GOAL, bound: 5 }],
      (run) => {
        run.push(
          planCheckRecord(1, {
            iteration: 1,
            verdict: "progress",
            followUps: [
              {
                kind: "cancel",
                slug: "beta",
                reason: "beta depends on missing work",
              },
            ],
          }),
        );
        expectThat(
          "sticky-baseline",
          "uncommitted round routed",
          run.outputs("goal").routedSinceConsult,
          true,
        );
        run.push(
          routesRecord(2, {
            iteration: 1,
            entries: [
              {
                slug: "beta",
                action: "continue",
                reason: "beta needs its missing work settled",
              },
            ],
            findings: [
              'task "beta" depends on missing task or milestone "gone"',
            ],
          }),
        );
        expectThat(
          "sticky-baseline",
          "baseline exit routed even with continue route",
          run.outputs("goal").routedSinceConsult,
          true,
        );
        expectThat(
          "sticky-baseline",
          "reason names baseline findings",
          run.outputs("goal").routedReason,
          "PM ladder architect exit with baseline findings",
        );
        run.push(
          planCheckRecord(3, {
            iteration: 2,
            verdict: "progress",
            followUps: [],
          }),
        );
        expectThat(
          "sticky-baseline",
          "clean second round checks",
          run.outputs("goal").checksUsed,
          2,
        );
        expectThat(
          "sticky-baseline",
          "next round",
          run.outputs("goal").nextRound,
          3,
        );
        expectThat(
          "sticky-baseline",
          "sticky baseline keeps routing",
          run.outputs("goal").routedSinceConsult,
          true,
        );
        expectThat(
          "sticky-baseline",
          "consultGate allows check under bound 5",
          run.outputs("goal").gateWithPlan,
          "check",
        );
        expectThat(
          "sticky-baseline",
          "sticky referral reaches boundary gate",
          run.outputs("goal").routedSinceConsult ||
            run.outputs("goal").gateWithPlan === "consult",
          true,
        );
      },
    );

    // 3. plan-check-checker-5.test.ts part 17: recovery-sealed crashes.
    runScenario(
      "recovery-sealed-crashes-ignored",
      [
        { key: "goal1", scope: GOAL, bound: 1 },
        { key: "goal2", scope: GOAL, bound: 2 },
      ],
      (run) => {
        const sealedCheck = (seq: number) =>
          planCheckRecord(seq, {
            iteration: 1,
            sealed: true,
            outcomeKind: "none",
            ok: false,
          });
        run.push(sealedCheck(1)).push(sealedCheck(2));
        expectThat(
          "sealed",
          "crashes use no rounds",
          run.outputs("goal2").checksUsed,
          0,
        );
        expectThat(
          "sealed",
          "next round is 1",
          run.outputs("goal2").nextRound,
          1,
        );
        expectThat(
          "sealed",
          "bound 2 gate allows check",
          run.outputs("goal2").gateWithPlan,
          "check",
        );
        expectThat(
          "sealed",
          "crashes do not summon architect",
          summonsArchitectAt(run.context("goal2"), 1),
          false,
        );

        run.push(
          planCheckRecord(3, {
            iteration: 1,
            outcomeKind: "none",
          }),
        );
        expectThat(
          "sealed",
          "genuine turn uses 1 round",
          run.outputs("goal2").checksUsed,
          1,
        );
        expectThat(
          "sealed",
          "genuine next round 2",
          run.outputs("goal2").nextRound,
          2,
        );
        expectThat(
          "sealed",
          "bound 1 gate consults",
          run.outputs("goal1").gateWithPlan,
          "consult",
        );
        expectThat(
          "sealed",
          "bound 2 gate still checks",
          run.outputs("goal2").gateWithPlan,
          "check",
        );
        expectThat(
          "sealed",
          "genuine no-verdict turn summons architect",
          summonsArchitectAt(run.context("goal2"), 1),
          true,
        );

        run.push(
          planCheckRecord(4, {
            iteration: 1,
            verdict: "progress",
            followUps: [],
          }),
        );
        expectThat(
          "sealed",
          "progress turn counts",
          run.outputs("goal2").checksUsed,
          2,
        );
        expectThat(
          "sealed",
          "bound 2 gate consults at 2",
          run.outputs("goal2").gateWithPlan,
          "consult",
        );
        expectThat(
          "sealed",
          "latest progress does not summon",
          summonsArchitectAt(run.context("goal2"), 1),
          false,
        );
        run.push(sealedCheck(5));

        run.push(consultRecord(10, { iteration: 1 }));
        expectThat(
          "sealed",
          "consult resets rounds",
          run.outputs("goal2").checksUsed,
          0,
        );
        run.push(
          planCheckRecord(11, {
            iteration: 1,
            verdict: "progress",
            followUps: [],
          }),
        );
        expectThat(
          "sealed",
          "check after consult counts",
          run.outputs("goal2").checksUsed,
          1,
        );
        const beforeSealedConsult = run.outputs("goal2").checksUsed;
        run.push(
          consultRecord(12, {
            iteration: 1,
            step: "architect",
            sealed: true,
          }),
        );
        expectThat(
          "sealed",
          "sealed architect crash does not reset window",
          run.outputs("goal2").checksUsed,
          beforeSealedConsult,
        );
        expectThat(
          "sealed",
          "sealed architect crash leaves next round",
          run.outputs("goal2").nextRound,
          2,
        );
      },
    );

    // 4. resume.ts planCheckSummonsArchitect: seq order, no verdict, live crash.
    runScenario(
      "summons-latest-by-seq-and-no-verdict",
      [{ key: "goal", scope: GOAL, bound: 2 }],
      (run) => {
        run.push(
          planCheckRecord(2, {
            iteration: 1,
            verdict: "progress",
            followUps: [],
          }),
        );
        expectThat(
          "summons",
          "progress does not summon",
          summonsArchitectAt(run.context("goal"), 1),
          false,
        );
        run.push(
          planCheckRecord(1, {
            iteration: 1,
            verdict: "architect",
            followUps: [],
          }),
        );
        expectThat(
          "summons",
          "latest by seq (seq 2 progress) wins over arrived-later seq 1",
          summonsArchitectAt(run.context("goal"), 1),
          false,
        );
      },
    );
    runScenario(
      "summons-no-verdict-and-live-crash",
      [{ key: "goal", scope: GOAL, bound: 2 }],
      (run) => {
        run.push(
          planCheckRecord(1, {
            iteration: 1,
            verdict: "progress",
            followUps: [],
          }),
        );
        expectThat(
          "summons-live",
          "progress false",
          summonsArchitectAt(run.context("goal"), 1),
          false,
        );
        run.push(
          planCheckRecord(2, {
            iteration: 1,
            sealed: true,
            outcomeKind: "none",
            ok: false,
          }),
        );
        expectThat(
          "summons-live",
          "sealed crash ignored",
          summonsArchitectAt(run.context("goal"), 1),
          false,
        );
        run.push(
          planCheckRecord(3, {
            iteration: 1,
            outcomeKind: "none",
            ended: false,
          }),
        );
        expectThat(
          "summons-live",
          "unended silent agent check summons",
          summonsArchitectAt(run.context("goal"), 1),
          true,
        );
        run.push(
          seqRecord(4, {
            iteration: 1,
            step: "plancheck",
            actor: "agent",
            ok: false,
            stop: { kind: "infra", cause: "crash" },
          }),
        );
        expectThat(
          "summons-live",
          "live (unsealed) crash summons",
          summonsArchitectAt(run.context("goal"), 1),
          true,
        );
        run.push(
          planCheckRecord(5, {
            iteration: 2,
            verdict: "progress",
            followUps: [],
          }),
        );
        expectThat(
          "summons-live",
          "iteration 1 unaffected by iteration 2",
          summonsArchitectAt(run.context("goal"), 1),
          true,
        );
        expectThat(
          "summons-live",
          "iteration 2 progress false",
          summonsArchitectAt(run.context("goal"), 2),
          false,
        );
      },
    );

    // 5. saga-checker-budget.test.ts: alpha's spent budget stops a second escalation.
    runScenario(
      "saga-checker-budget-stops-second-escalation",
      [
        { key: "goal", scope: GOAL, bound: 1 },
        { key: "alpha", scope: ALPHA, bound: 1 },
        { key: "beta", scope: BETA, bound: 1 },
      ],
      (run) => {
        run.push(
          seqRecord(1, {
            iteration: 1,
            step: "architect",
            actor: "agent",
            outcome: done({
              summary: "registered both epics",
              decision: "continue",
            }),
          }),
        );
        run.push(
          planCheckRecord(2, {
            iteration: 2,
            architect: "alpha",
            verdict: "progress",
            followUps: [
              {
                kind: "cancel",
                slug: "alpha.fix",
                reason: "the dead dep is not derivable from the plan",
              },
            ],
          }),
        );
        run.push(
          seqRecord(3, {
            iteration: 2,
            step: "pm",
            actor: "agent",
            outcome: done({ summary: "left alpha.fix for the architect" }),
          }),
        );
        run.push(
          routesRecord(4, {
            iteration: 2,
            entries: [
              {
                slug: "alpha.fix",
                action: "leave",
                reason: "the dead dep is not the plan's to derive",
              },
            ],
            findings: [
              'task "alpha.fix" depends on missing task or milestone "gone"',
            ],
          }),
        );
        expectThat(
          "saga-budget",
          "alpha one round",
          run.outputs("alpha").checksUsed,
          1,
        );
        expectThat(
          "saga-budget",
          "alpha budget spent",
          run.outputs("alpha").budgetSpent,
          true,
        );
        expectThat(
          "saga-budget",
          "alpha routed",
          run.outputs("alpha").routedSinceConsult,
          true,
        );
        expectThat(
          "saga-budget",
          "alpha next round 2",
          run.outputs("alpha").nextRound,
          2,
        );
        expectThat(
          "saga-budget",
          "alpha gate consults",
          run.outputs("alpha").gateWithPlan,
          "consult",
        );
        expectThat(
          "saga-budget",
          "beta untouched",
          run.outputs("beta").checksUsed,
          0,
        );
        expectThat(
          "saga-budget",
          "beta gate checks",
          run.outputs("beta").gateWithPlan,
          "check",
        );
        expectThat(
          "saga-budget",
          "goal untouched",
          run.outputs("goal").checksUsed,
          0,
        );

        run.push(
          planCheckRecord(5, {
            iteration: 3,
            verdict: "architect",
            followUps: [],
          }),
        );
        expectThat(
          "saga-budget",
          "status-only goal check counted",
          run.outputs("goal").checksUsed,
          1,
        );
        expectThat(
          "saga-budget",
          "status-only architect verdict routes",
          run.outputs("goal").routedSinceConsult,
          true,
        );
        expectThat(
          "saga-budget",
          "status-only goal gate consults",
          run.outputs("goal").gateWithPlan,
          "consult",
        );
        expectThat(
          "saga-budget",
          "alpha still spent before top turn",
          run.outputs("alpha").gateWithPlan,
          "consult",
        );

        run.push(
          seqRecord(6, {
            iteration: 3,
            step: "architect",
            actor: "agent",
            outcome: done({ summary: "goal complete", decision: "done" }),
          }),
        );
        expectThat(
          "saga-budget",
          "top turn resets goal",
          run.outputs("goal").checksUsed,
          0,
        );
        expectThat(
          "saga-budget",
          "top turn resets alpha",
          run.outputs("alpha").checksUsed,
          0,
        );
        expectThat(
          "saga-budget",
          "top turn clears alpha routing",
          run.outputs("alpha").routedSinceConsult,
          false,
        );
        expectThat(
          "saga-budget",
          "goal gate checks after reset",
          run.outputs("goal").gateWithPlan,
          "check",
        );
      },
    );

    // 6. epic-drain-checker-round.test.ts: spent budget alone vs routed spend.
    runScenario(
      "epic-drain-budget-alone",
      [
        { key: "goal", scope: GOAL, bound: 1 },
        { key: "alpha", scope: ALPHA, bound: 1 },
        { key: "beta", scope: BETA, bound: 1 },
      ],
      (run) => {
        run.push(
          planCheckRecord(1, {
            iteration: 1,
            verdict: "progress",
            followUps: [],
          }),
        );
        run.push(
          planCheckRecord(2, {
            iteration: 1,
            architect: "alpha",
            verdict: "progress",
            followUps: [],
          }),
        );
        run.push(
          planCheckRecord(3, {
            iteration: 1,
            architect: "beta",
            verdict: "progress",
            followUps: [],
          }),
        );
        for (const key of ["goal", "alpha", "beta"]) {
          expectThat(
            "drain-alone",
            `${key} budget spent`,
            run.outputs(key).budgetSpent,
            true,
          );
          expectThat(
            "drain-alone",
            `${key} not routed`,
            run.outputs(key).routedSinceConsult,
            false,
          );
          expectThat(
            "drain-alone",
            `${key} gate consults on budget`,
            run.outputs(key).gateWithPlan,
            "consult",
          );
          expectThat(
            "drain-alone",
            `${key} next round 2`,
            run.outputs(key).nextRound,
            2,
          );
        }
      },
    );
    runScenario(
      "epic-drain-only-routed-epic",
      [
        { key: "alpha", scope: ALPHA, bound: 1 },
        { key: "beta", scope: BETA, bound: 1 },
      ],
      (run) => {
        run.push(
          planCheckRecord(1, {
            iteration: 1,
            architect: "alpha",
            verdict: "architect",
            followUps: [],
          }),
        );
        run.push(
          planCheckRecord(2, {
            iteration: 1,
            architect: "beta",
            verdict: "progress",
            followUps: [],
          }),
        );
        expectThat(
          "drain-routed",
          "alpha routed",
          run.outputs("alpha").routedSinceConsult,
          true,
        );
        expectThat(
          "drain-routed",
          "alpha budget spent",
          run.outputs("alpha").budgetSpent,
          true,
        );
        expectThat(
          "drain-routed",
          "alpha gate consults",
          run.outputs("alpha").gateWithPlan,
          "consult",
        );
        expectThat(
          "drain-routed",
          "beta not routed",
          run.outputs("beta").routedSinceConsult,
          false,
        );
        expectThat(
          "drain-routed",
          "beta budget spent",
          run.outputs("beta").budgetSpent,
          true,
        );
        expectThat(
          "drain-routed",
          "beta gate consults on budget",
          run.outputs("beta").gateWithPlan,
          "consult",
        );
      },
    );

    // 7. plan-check-forced.test.ts: status-only progress check with no follow-up PM.
    runScenario(
      "forced-status-only-check-no-followup",
      [{ key: "goal", scope: GOAL, bound: 2 }],
      (run) => {
        run.push(
          planCheckRecord(1, {
            iteration: 1,
            verdict: "progress",
            followUps: [
              { kind: "replace", slug: "beta", reason: "mechanical park" },
            ],
          }),
        );
        expectThat(
          "forced",
          "status-only turn counted",
          run.outputs("goal").checksUsed,
          1,
        );
        expectThat(
          "forced",
          "no accepted routes record reads as routed",
          run.outputs("goal").routedSinceConsult,
          true,
        );
        expectThat(
          "forced",
          "consult gate ignores routing when budget allows",
          run.outputs("goal").gateWithPlan,
          "check",
        );
        expectThat(
          "forced",
          "progress verdict does not summon",
          summonsArchitectAt(run.context("goal"), 1),
          false,
        );
        run.push(
          consultRecord(2, { iteration: 1 }),
        );
        expectThat(
          "forced",
          "architect consult resets goal window",
          run.outputs("goal").checksUsed,
          0,
        );
        expectThat(
          "forced",
          "goal gate checks after reset",
          run.outputs("goal").gateWithPlan,
          "check",
        );
      },
    );

    // 8. plan-check-checker-5.test.ts part 12: default bound 2 and knob 5.
    runScenario(
      "rounds-bound-default-and-knob",
      [
        { key: "b2", scope: GOAL, bound: 2 },
        { key: "b5", scope: GOAL, bound: 5 },
      ],
      (run) => {
        run.push(
          planCheckRecord(1, {
            iteration: 1,
            verdict: "progress",
            followUps: [],
          }),
        );
        expectThat(
          "bounds",
          "b2 budget open after 1",
          run.outputs("b2").budgetSpent,
          false,
        );
        expectThat(
          "bounds",
          "b2 gate check after 1",
          run.outputs("b2").gateWithPlan,
          "check",
        );
        run.push(
          planCheckRecord(2, {
            iteration: 1,
            verdict: "progress",
            followUps: [],
          }),
        );
        expectThat(
          "bounds",
          "b2 budget spent at 2",
          run.outputs("b2").budgetSpent,
          true,
        );
        expectThat(
          "bounds",
          "b2 gate consults at 2",
          run.outputs("b2").gateWithPlan,
          "consult",
        );
        expectThat(
          "bounds",
          "b5 budget open at 2",
          run.outputs("b5").budgetSpent,
          false,
        );
        expectThat(
          "bounds",
          "b5 gate checks at 2",
          run.outputs("b5").gateWithPlan,
          "check",
        );
      },
    );

    console.log(
      `regression total: ${scenarioCount} scenarios, ${regression.comparisons} parity comparisons, ${expectationCount} expectations, ${expectationFailures.length + regression.mismatches.length} failures`,
    );
    expect(regression.mismatches).toEqual([]);
    expect(expectationFailures).toEqual([]);
  });
});
