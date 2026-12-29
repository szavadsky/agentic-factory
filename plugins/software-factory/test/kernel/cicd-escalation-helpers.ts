/**
 * Shared setup for the CI/CD escalation tests: a temporary-workaround
 * incident whose repair task then parked unmerged.
 */

import { skipAndOpenRepair } from "../../src/kernel/cicd-repair.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { parked, task } from "./helpers.js";
import { writeTask } from "./s2-helpers.js";

export const CICD_TEST_FILE = "test/kernel/widget.test.ts";
export const CICD_TEST_CAUSE = `${CICD_TEST_FILE} times out on a loaded runner`;

/** A temporary-workaround incident whose repair task then parked unmerged. */
export async function parkedRepairIncident(
  runtime: KernelRuntime,
): Promise<{ repairSlug: string; concernSeq: number }> {
  await writeTask(runtime, task("dev-1"));
  const turn = await runtime.store.startRecord({
    iteration: 1,
    step: "implement",
    round: 1,
    actor: "agent",
    slug: "dev-1",
  });
  const raise = await turn.finish({
    ok: true,
    outcome: {
      ending: { ending: "integrate" },
      summary: "dev done",
      concerns: [],
      forward: [],
      cicdConcern: {
        kind: "flaky",
        summary: "flaky goal gates",
        evidence: CICD_TEST_CAUSE,
      },
    },
  });
  const repairSlug = await skipAndOpenRepair(
    runtime,
    {
      concernSeq: raise.seq,
      slug: "dev-1",
      step: "implement",
      kind: "flaky",
      summary: "flaky goal gates",
      evidence: CICD_TEST_CAUSE,
    },
    [CICD_TEST_FILE],
    CICD_TEST_CAUSE,
  );
  await runtime.store.appendRecord(
    scriptMeta(1, DEV_PIPELINE_STEP, { slug: "dev-1" }),
    {
      ok: true,
      cicdPipeline: {
        concernSeq: raise.seq,
        kind: "flaky",
        outcome: "temporary workaround",
        summary: "skipped flaky test",
        worktree: runtime.paths.goalCheckout,
      },
    },
  );
  await runtime.store.appendRecord(scriptMeta(1, "merge", { slug: "dev-1" }), {
    ok: true,
  });
  await parked(runtime, repairSlug, "gates: still red");
  return { repairSlug, concernSeq: raise.seq };
}
