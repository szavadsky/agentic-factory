/**
 * The tester: one turn per launch that runs the slow gate tier and then the
 * `slow.prompt` on the goal branch head, beside the iteration loop. The loop
 * never awaits it; the launch end kills a tester still running and records it
 * `skipped`.
 */
import path from "node:path";
import { ensureWorktreeSetup } from "../core/checks/setup.js";
import type { Finding } from "../core/checks/findings.js";
import type { CheckResult } from "../core/checks/types.js";
import { logger } from "../core/logger.js";
import { runAgentTurn } from "./agent.js";
import { commitTree, resetBaselineWorktree } from "./baseline-reuse.js";
import { makeCause } from "./cause.js";
import { boundaryTarget } from "./flow-context.js";
import { judgedTesterChecks } from "./gate-tree.js";
import {
  isAdvisoryCheck,
  isInfraCheck,
  reapGateProcesses,
  runGates,
} from "./gates.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { postSteer } from "./mailbox.js";
import { scriptMeta } from "./record.js";
import { recordDirName } from "./store/folder-records.js";
import { slowTierOnly } from "./slow-fast.js";
import { separateHoldOpen } from "./separate-hold.js";
import { TESTER_STEP, type Tester } from "./tester-types.js";
import type { Concern, Outcome } from "./types/outcome.js";
import type {
  KernelRuntime,
  RecordedConcern,
  SlowFastMode,
  StepRecord,
} from "./types.js";
import { integrationHead } from "./worktree.js";

/** The tester's scratch worktree, kept beside the goal checkout like the baseline's. */
function testerScratchPath(runtime: KernelRuntime): string {
  return path.join(
    path.dirname(runtime.paths.goalCheckout),
    `${path.basename(runtime.store.goalDir)}-tester`,
  );
}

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

/** A gate concern's failing summary and fingerprints, read from its check. */
function gateFailure(
  concern: RecordedConcern,
  checks: readonly CheckResult[],
): string {
  const check = checks.find(
    (c) =>
      !c.ok &&
      concern.evidence === c.name &&
      concern.text === gateConcernText(c.name),
  );
  if (!check) return "";
  const fingerprints = findingFingerprints(check);
  const findings =
    fingerprints.length > 0 ? `; findings: ${fingerprints.join(", ")}` : "";
  return ` (failing: ${check.summary}${findings})`;
}

function testerConcernLine(
  { concern, recordId, index }: CarriedConcern,
  checks: readonly CheckResult[],
) {
  const evidence = concern.evidence ? ` (evidence: ${concern.evidence})` : "";
  return `- ${recordId}#${index + 1} [${concern.kind}, ${concern.calibration}]: ${concern.text}${evidence}${gateFailure(concern, checks)}`;
}

function findingFingerprints(check: CheckResult): string[] {
  const findings = (check.details as { findings?: Finding[] } | undefined)
    ?.findings;
  return (findings ?? []).map((finding) => finding.fingerprint);
}

/**
 * One concern per red slow gate, keyed by the gate alone: the concern id
 * hashes text and evidence, so a changed failure set stays one concern and a
 * `fixes: [<id>]` keeps matching. Kind `risk` and calibration `architect` carry
 * weight in the `separate` hold. Advisory and infra reds raise none. The
 * failing summary reaches the steer from the check, not the concern.
 */
function redGateConcerns(checks: readonly CheckResult[]): Concern[] {
  return checks
    .filter(
      (check) =>
        !check.ok &&
        !check.skipped &&
        !isAdvisoryCheck(check) &&
        !isInfraCheck(check),
    )
    .map(
      (check): Concern => ({
        kind: "risk",
        calibration: "architect",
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
  checks: readonly CheckResult[],
): Promise<void> {
  const text = [
    `# Tester concerns on goal head ${head.slice(0, 10)}`,
    "",
    "The tester raised these concerns beside the iteration loop. Route them like any steer. The PM routes this steer in `steerRoutes`; the architect answers each concern by its id in `steerAnswers`.",
    "",
    ...concerns.map((concern) => testerConcernLine(concern, checks)),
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
    signal,
  });
  return carried(turn.record, turn.outcome?.concerns ?? []);
}

async function runTester(
  runtime: KernelRuntime,
  signal: AbortSignal,
  mode: SlowFastMode,
  slowIds: ReadonlySet<string>,
  slowPrompt: string | undefined,
): Promise<void> {
  const record = await runtime.store.startRecord(scriptMeta(0, TESTER_STEP));
  const scratch = testerScratchPath(runtime);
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
    head = await integrationHead(runtime);
    const ready = await resetBaselineWorktree(
      runtime.paths.repoRoot,
      scratch,
      head,
    );
    if (!ready.ok)
      throw new Error(`could not create tester worktree: ${ready.error}`);
    const setup = await ensureWorktreeSetup({
      commands: runtime.configs.repo.setup,
      cwd: scratch,
    });
    if (setup && !setup.ok) throw new Error(setup.error ?? "setup failed");
    tree = await commitTree(runtime.paths.repoRoot, head);
    const judged =
      slowIds.size === 0
        ? undefined
        : judgedTesterChecks(await runtime.store.listRecords(), tree, slowIds);
    if (judged?.checks) {
      checks = judged.checks;
      reusedFrom = judged.seq;
    } else {
      checks = await runGates(runtime, scratch, { only: slowIds, signal });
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
  if (signal.aborted) {
    await record.finish({
      ok: false,
      skipped: true,
      checks,
      ...(tree === undefined ? {} : { tree }),
      cause: makeCause("note", "skipped: the launch ended before the tester"),
    });
    return;
  }
  const gateConcerns = redGateConcerns(checks);
  const finished = await record.finish({
    ok: failure === undefined && checks.every((check) => check.ok),
    checks,
    ...(tree === undefined ? {} : { tree }),
    ...(reusedFrom === undefined ? {} : { reusedFrom }),
    ...(failure === undefined ? {} : { cause: makeCause("error", failure) }),
    ...gateConcernOutcome(checks, gateConcerns),
  });
  const concerns = [...carried(finished, gateConcerns), ...agentConcerns];
  // A tester killed while its record settles posts nothing after the drain.
  if (
    mode === "steer" &&
    head !== undefined &&
    concerns.length > 0 &&
    !signal.aborted
  )
    await postTesterSteer(runtime, finished, head, concerns, checks);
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
  let unrecorded: { error: unknown } | undefined;
  const done = runTester(runtime, abort.signal, mode, only, slowPrompt)
    .catch((error: unknown) => {
      unrecorded = { error };
    })
    .finally(() => {
      finished = true;
    });
  return {
    async stop() {
      if (!finished) abort.abort();
      await done;
      if (unrecorded) throw unrecorded.error;
    },
  };
}
