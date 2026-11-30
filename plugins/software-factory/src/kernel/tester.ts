/**
 * The tester: one turn per launch that runs the slow gate tier and then the
 * `slow.prompt` on the goal branch head, beside the iteration loop. The loop
 * never awaits it; the launch end kills a tester still running and records it
 * `skipped`.
 */
import path from "node:path";
import { ensureWorktreeSetup } from "../core/checks/setup.js";
import type { CheckResult } from "../core/checks/types.js";
import { logger } from "../core/logger.js";
import { runAgentTurn } from "./agent.js";
import { commitTree, resetBaselineWorktree } from "./baseline-reuse.js";
import { makeCause } from "./cause.js";
import { boundaryTarget } from "./flow-context.js";
import { judgedTesterChecks } from "./gate-tree.js";
import { reapGateProcesses, runGates } from "./gates.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { scriptMeta } from "./record.js";
import { slowTierOnly } from "./slow-fast.js";
import type { Tester } from "./tester-types.js";
import type { KernelRuntime, SlowFastMode } from "./types.js";
import { integrationHead } from "./worktree.js";

/** Step of the tester's records: the script record with the gate checks and the agent turn with the concerns. */
export const TESTER_STEP = "tester";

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

async function runTester(
  runtime: KernelRuntime,
  signal: AbortSignal,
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
  try {
    const head = await integrationHead(runtime);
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
    if (slowPrompt !== undefined && !signal.aborted) {
      await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, TESTER_STEP),
        cwd: scratch,
        meta: { iteration: 0, step: TESTER_STEP, round: 1 },
        vars: {
          checkout: scratch,
          goal_head: head,
          gate_results: gateResults(checks),
          slow_prompt: slowPrompt,
        },
        expectation: KERNEL_TURN_STEPS.tester,
        signal,
      });
    }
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
  await record.finish({
    ok: failure === undefined && checks.every((check) => check.ok),
    checks,
    ...(tree === undefined ? {} : { tree }),
    ...(reusedFrom === undefined ? {} : { reusedFrom }),
    ...(failure === undefined ? {} : { cause: makeCause("error", failure) }),
  });
}

/**
 * Starts the tester beside the iteration loop, or nothing when the mode is
 * `off` or the run configures no slow gate and no slow prompt.
 */
export function startTester(
  runtime: KernelRuntime,
  mode: SlowFastMode,
): Tester | undefined {
  if (mode === "off") return undefined;
  const { only } = slowTierOnly(runtime);
  const slowPrompt = runtime.configs.run.slowFastGate?.slow?.prompt;
  if (only.size === 0 && slowPrompt === undefined) return undefined;
  const abort = new AbortController();
  let finished = false;
  let unrecorded: { error: unknown } | undefined;
  const done = runTester(runtime, abort.signal, only, slowPrompt)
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
