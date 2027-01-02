/** One plan-check round and, on progress, its follow-up PM turn. */

import { waitForOutageRetry } from "./outage-retry.js";
import { runPlanCheck } from "./plan-check.js";
import type {
  PlanCheckRound,
  PlanCheckTurnOptions,
} from "./plan-check-types.js";
import { runPlanCheckPm } from "./pm/routes/plan-check.js";
import type { KernelRuntime } from "./types.js";

/**
 * One plan-check round and, on `progress`, its follow-up PM turn. The round is
 * shared by the boundary gate and dispatch, so one `planCheckRounds` budget
 * covers both: a round is spent whether the PM continued a slug or left it
 * for the architect. An infra stop is carried in `infra` for the caller to
 * stop on, as are an `architect` verdict and an empty follow-up list; a
 * follow-up PM exit is carried in `status` and `findings`, so the caller can
 * hand its unfixed findings to the next consult. Only continued work resumes
 * dispatch.
 */
export async function runPlanCheckRound(
  runtime: KernelRuntime,
  opts: PlanCheckTurnOptions,
): Promise<PlanCheckRound> {
  const turn = await runPlanCheck(runtime, opts);
  if (turn.infra)
    return {
      turn,
      continued: [],
      status: "checked",
      findings: [],
      infra: turn.infra,
    };
  if (turn.verdict !== "progress" || turn.followUps.length === 0)
    return { turn, continued: [], status: "checked", findings: [] };
  const pmOpts = {
    iteration: opts.iteration,
    state: opts.state,
    packPath: opts.packPath ?? "",
    followUps: turn.followUps,
    cwd: runtime.paths.goalCheckout,
    ...(opts.epic ? { scope: { kind: "epic" as const, epic: opts.epic } } : {}),
  };
  let followed = await runPlanCheckPm(runtime, pmOpts);
  while (followed.status === "infra" && (await waitForOutageRetry(runtime)))
    followed = await runPlanCheckPm(runtime, pmOpts);
  return {
    turn,
    continued: followed.continued,
    status: followed.status,
    findings: followed.status === "architect" ? followed.findings : [],
    ...(followed.status === "infra" ? { infra: followed.stop } : {}),
  };
}
