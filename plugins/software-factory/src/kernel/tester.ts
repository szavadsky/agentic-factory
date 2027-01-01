/**
 * The tester: one turn per launch that runs the slow gate tier and then the
 * `slow.prompt` on the goal branch head, beside the iteration loop. The loop
 * never awaits it; the launch end kills a tester still running and records it
 * `skipped`.
 */

import { ensureWorktreeSetup } from "../core/checks/setup.js";
import type { CheckResult } from "../core/checks/types.js";
import { logger } from "../core/logger.js";
import { runAgentTurn } from "./agent.js";
import { makeCause } from "./cause.js";
import {
  gateConcernIdentity,
  withTesterRoutedFingerprints,
} from "./concern-identities.js";
import { devCicdGateCatalog } from "./dev-cicd-gates.js";
import { boundaryTarget } from "./flow-context.js";
import {
  commitGateLedgerRoutes,
  evaluateTesterChecks,
  type GateFailureIdentity,
} from "./gate-identity-ledger.js";
import {
  isAdvisoryCheck,
  isCleanupUnresolved,
  isInfraCheck,
} from "./gate-predicates.js";
import {
  judgedChecks,
  judgedReused,
  judgedReusedSource,
  judgeTree,
} from "./gate-tree.js";
import { reapGateProcesses } from "./gates.js";
import { postSteer } from "./mailbox.js";
import { TESTER_LEASE_PRIORITY } from "./next.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { kernelStepOutcomeSchema } from "./outcome-schemas.js";
import { finishWithInfraError, scriptMeta } from "./record.js";
import { separateHoldOpen } from "./separate-hold.js";
import { slowTierOnly } from "./slow-fast.js";
import { recordDirName } from "./store/record-identity.js";
import { prepareTesterTree } from "./tester-tree.js";
import { TESTER_STEP, type Tester } from "./tester-types.js";
import { extractTimingConcerns } from "./timing-concerns.js";
import type { Concern, Outcome } from "./types/outcome.js";
import type {
  KernelRuntime,
  RecordedConcern,
  SlowFastMode,
  StepRecord,
} from "./types.js";
import { testerScratchRoot } from "./worktree.js";

function gateResults(checks: readonly CheckResult[]): string {
  if (checks.length === 0) return "no slow gate ran";
  return checks
    .map(
      (check) =>
        `- ${check.name}: ${check.ok ? "green" : "red"} — ${check.summary}`,
    )
    .join("\n");
}

/** A concern with the record that carries it, so the steer names the id ingest assigns (`<recordId>#<n>`). */
interface CarriedConcern {
  recordId: string;
  index: number;
  concern: RecordedConcern;
}

function carried(
  record: StepRecord,
  concerns: readonly RecordedConcern[],
): CarriedConcern[] {
  const recordId = recordDirName(record.seq, record);
  return concerns.map((concern, index) => ({ recordId, index, concern }));
}

function gateConcernText(name: string): string {
  return `slow gate ${name} is red`;
}

/** A gate concern's routed identities, read from the gate ledger route. */
function gateFailure(
  concern: RecordedConcern,
  routedByGate: ReadonlyMap<string, readonly GateFailureIdentity[]>,
): string {
  if (!concern.evidence || concern.text !== gateConcernText(concern.evidence))
    return "";
  const identities = routedByGate.get(concern.evidence) ?? [];
  if (identities.length === 0) return "";
  const labels = identities.map((item) => item.label ?? item.fingerprint);
  const fingerprints = identities.map((item) => item.fingerprint);
  const findings =
    fingerprints.length > 0 ? `; findings: ${fingerprints.join(", ")}` : "";
  return ` (failing: ${identities.length} failing: ${labels.join(", ")}${findings})`;
}

function testerConcernLine(
  { concern, recordId, index }: CarriedConcern,
  routedByGate: ReadonlyMap<string, readonly GateFailureIdentity[]>,
) {
  const evidence = concern.evidence ? ` (evidence: ${concern.evidence})` : "";
  return `- ${recordId}#${index + 1} [${concern.kind}]: ${concern.text}${evidence}${gateFailure(concern, routedByGate)}`;
}

/**
 * One concern per red slow gate with new or regressed identities in the gate
 * ledger, keyed by the gate alone: the concern id hashes text and evidence, so
 * a changed failure set stays one concern and a `fixes: [<id>]` keeps
 * matching. Known open identities do not re-steer or re-hold.
 */
function redGateConcerns(
  checks: readonly CheckResult[],
  routedByGate: ReadonlyMap<string, readonly GateFailureIdentity[]>,
): Concern[] {
  return checks
    .filter(
      (check) =>
        !check.ok &&
        !check.skipped &&
        !isAdvisoryCheck(check) &&
        !isInfraCheck(check) &&
        !isCleanupUnresolved(check) &&
        routedByGate.has(check.name),
    )
    .map(
      (check): Concern => ({
        kind: "risk",
        text: gateConcernText(check.name),
        evidence: check.name,
      }),
    );
}

function gateConcernOutcome(
  checks: readonly CheckResult[],
  concerns: readonly Concern[],
): { outcome?: Outcome } {
  if (concerns.length === 0) return {};
  return {
    outcome: {
      status: "done",
      summary: gateResults(checks),
      concerns: [...concerns],
      forward: [],
    },
  };
}

function withRoutedSnapshots(
  checks: readonly CheckResult[],
  routedByGate: ReadonlyMap<string, readonly GateFailureIdentity[]>,
): CheckResult[] {
  return checks.map((check) =>
    withTesterRoutedFingerprints(
      check,
      (routedByGate.get(check.name) ?? []).map((item) => item.fingerprint),
    ),
  );
}

/**
 * Posts the tester's concerns as one steer, so the next architect or PM turn
 * answers them whether or not an iteration is open. The id carries the script
 * record's seq: a replay is not delivered twice.
 */
async function postTesterSteer(
  runtime: KernelRuntime,
  record: StepRecord,
  head: string,
  concerns: readonly CarriedConcern[],
  routedByGate: ReadonlyMap<string, readonly GateFailureIdentity[]>,
): Promise<void> {
  const text = [
    `# Tester concerns on goal head ${head.slice(0, 10)}`,
    "",
    "The tester raised these concerns beside the iteration loop. Route them like any steer. The PM routes this steer in `steerRoutes`; the architect answers each concern by its id in `steerAnswers`.",
    "",
    ...concerns.map((concern) => testerConcernLine(concern, routedByGate)),
  ].join("\n");
  await postSteer(runtime.store, `tester-${record.seq}`, text);
}

async function runTesterTurn(
  runtime: KernelRuntime,
  signal: AbortSignal,
  input: {
    scratch: string;
    head: string;
    slowPrompt: string;
    gateResults: string;
  },
): Promise<CarriedConcern[]> {
  const turn = await runAgentTurn(runtime, {
    target: boundaryTarget(runtime, TESTER_STEP),
    cwd: input.scratch,
    meta: { iteration: 0, step: TESTER_STEP, round: 1 },
    vars: {
      checkout: input.scratch,
      goal_head: input.head,
      gate_results: input.gateResults,
      slow_prompt: input.slowPrompt,
    },
    expectation: KERNEL_TURN_STEPS.tester,
    outcomeSchema: kernelStepOutcomeSchema("tester"),
    leasePriority: TESTER_LEASE_PRIORITY,
    signal,
  });
  return carried(turn.record, turn.outcome?.concerns ?? []);
}

async function runTesterSetup(
  runtime: KernelRuntime,
  dirs: readonly string[],
): Promise<void> {
  for (const dir of dirs) {
    const setup = await ensureWorktreeSetup({
      commands: runtime.configs.repo.setup,
      cwd: dir,
    });
    if (setup && !setup.ok) throw new Error(setup.error ?? "setup failed");
  }
}

async function runTester(
  runtime: KernelRuntime,
  signal: AbortSignal,
  mode: SlowFastMode,
  slowIds: ReadonlySet<string>,
  slowPrompt: string | undefined,
  onRecordSettled: () => void,
): Promise<void> {
  const record = await runtime.store.startRecord(scriptMeta(0, TESTER_STEP));
  const scratch = testerScratchRoot(runtime);
  let reaping: Promise<void> | undefined;
  const onAbort = (): void => {
    reaping = reapGateProcesses(scratch);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  let checks: CheckResult[] = [];
  let tree: string | undefined;
  let reusedFrom: number | undefined;
  let failure: string | undefined;
  let head: string | undefined;
  let agentConcerns: CarriedConcern[] = [];
  try {
    const prepared = await prepareTesterTree(runtime, scratch);
    head = prepared.head;
    tree = prepared.tree;
    await runTesterSetup(runtime, prepared.dirs);
    if (slowIds.size > 0) {
      const judged = await judgeTree({
        env: runtime,
        cwd: scratch,
        tree,
        only: slowIds,
        leasePriority: TESTER_LEASE_PRIORITY,
        signal,
        reuse: "green",
      });
      checks = judgedChecks(judged);
      if (judgedReused(judged)) reusedFrom = judgedReusedSource(judged)?.seq;
    }
    if (slowPrompt !== undefined && !signal.aborted)
      agentConcerns = await runTesterTurn(runtime, signal, {
        scratch,
        head,
        slowPrompt,
        gateResults: gateResults(checks),
      });
  } catch (err) {
    failure = (err as Error).message;
    logger.warn(`[factory] tester failed: ${failure}`);
  } finally {
    signal.removeEventListener("abort", onAbort);
    await reapGateProcesses(scratch);
    await reaping;
  }
  const stamps = {
    ...(tree === undefined ? {} : { tree }),
    ...(head === undefined ? {} : { commit: head }),
  };
  if (signal.aborted) {
    await record.finish({
      ok: false,
      skipped: true,
      checks: withRoutedSnapshots(
        checks,
        new Map<string, readonly GateFailureIdentity[]>(),
      ),
      ...stamps,
      cause: makeCause("note", "skipped: the launch ended before the tester"),
    });
    return;
  }
  let routedByGate: ReadonlyMap<string, readonly GateFailureIdentity[]> =
    new Map();
  let gateConcerns: ReturnType<typeof redGateConcerns> = [];
  let concernOutcome: ReturnType<typeof gateConcernOutcome> = {};
  let markedChecks = checks;
  try {
    routedByGate = await evaluateTesterChecks(runtime.store, checks, {
      flows: runtime.configs.process.flows,
      gateCatalog: devCicdGateCatalog(runtime),
      iteration: 0,
      seq: record.meta.seq,
    });
    const timing = extractTimingConcerns(checks);
    markedChecks = timing.markedChecks;
    gateConcerns = [
      ...redGateConcerns(checks, routedByGate),
      ...timing.concerns,
    ];
    concernOutcome = gateConcernOutcome(checks, gateConcerns);
  } catch (err) {
    // A ledger/eval throw is infra, not a gate verdict: close infra and post nothing.
    await finishWithInfraError(record, err);
    return;
  }
  const recordedChecks = withRoutedSnapshots(markedChecks, routedByGate);
  const finished = await record.finish({
    ok:
      failure === undefined &&
      checks.every((check) => check.ok && !isCleanupUnresolved(check)),
    checks: recordedChecks,
    ...stamps,
    ...(reusedFrom === undefined ? {} : { reusedFrom }),
    ...(failure === undefined ? {} : { cause: makeCause("error", failure) }),
    ...concernOutcome,
  });
  onRecordSettled();
  if (routedByGate.size > 0) {
    const routes = [...routedByGate.entries()].flatMap(
      ([gateName, identities]) => {
        const concern = (finished.outcome?.concerns ?? []).find(
          (c) =>
            c.evidence === gateName && c.text === gateConcernText(gateName),
        );
        return concern
          ? identities.map((identity) => ({
              identities: [identity],
              owner: {
                kind: "concern" as const,
                id: gateConcernIdentity(
                  gateName,
                  identity.fingerprint,
                  identity.repo,
                ),
              },
            }))
          : [];
      },
    );
    await commitGateLedgerRoutes(runtime.store, routes, {
      seq: finished.seq,
      iteration: finished.iteration,
    });
  }
  const concerns = [...carried(finished, gateConcerns), ...agentConcerns];
  // A tester killed while its record settles posts nothing after the drain.
  if (
    mode === "steer" &&
    head !== undefined &&
    concerns.length > 0 &&
    !signal.aborted
  )
    await postTesterSteer(runtime, finished, head, concerns, routedByGate);
}

/**
 * Starts the tester beside the iteration loop, or nothing when the mode is
 * `off`, the run configures no slow gate and no slow prompt, or a tester
 * concern's `separate` hold is still open.
 */
export async function startTester(
  runtime: KernelRuntime,
  mode: SlowFastMode,
): Promise<Tester | undefined> {
  if (mode === "off") return undefined;
  const { only } = slowTierOnly(runtime);
  const slowPrompt = runtime.configs.run.slowFastGate?.slow?.prompt;
  if (only.size === 0 && slowPrompt === undefined) return undefined;
  if (await separateHoldOpen(runtime, mode)) return undefined;
  const abort = new AbortController();
  let finished = false;
  let recordSettled = false;
  let unrecorded: { error: unknown } | undefined;
  const done = runTester(runtime, abort.signal, mode, only, slowPrompt, () => {
    recordSettled = true;
  })
    .catch((error: unknown) => {
      unrecorded = { error };
    })
    .finally(() => {
      finished = true;
    });
  return {
    async stop() {
      // A settled record still has to finish its route commit and concern steer.
      if (!finished && !recordSettled) abort.abort();
      await done;
      if (unrecorded) throw unrecorded.error;
    },
  };
}
