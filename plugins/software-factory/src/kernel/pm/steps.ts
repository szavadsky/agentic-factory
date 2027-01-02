/** The PM flow: its configured steps and the runner that walks them. */
import { runAgentTurn } from "../agent.js";
import { agentSession, compactForReuse } from "../agent-session.js";
import { reloadConfigsIfChanged } from "../config-reload.js";
import { resolveTurn } from "../flow-context.js";
import { resolveRoleAlias } from "../role-alias.js";
import { repairFields } from "../flow-context-targets.js";
import { generalOutcomeSchema } from "../outcome-schemas.js";
import { formatPlanList } from "../plan-file.js";
import { hasStopFile } from "../launch-bounds.js";
import { canReuseNextIteration } from "../session-policy.js";
import type { SessionLaunch } from "../session-types.js";
import type {
  ArchitectReason,
  KernelRuntime,
  PmFlowStep,
  State,
} from "../types.js";
import { DEFAULT_PM_FLOW_STEPS } from "../types.js";
import { runPm } from "./ladder.js";
import { NO_TURN_INPUTS } from "./pm-turn.js";
import { planDiffIgnoredSlugs } from "./plan-bullet-edits.js";
import { previousPlanBaseline } from "./plan-bullets.js";
import { planDiffPrompt, pmTurnVars } from "./prompts.js";
import { readTasks, snapshotPlans } from "./reconcile.js";
import { GOAL_PM_SCOPE, scopeEpic, scopePlanFile } from "./scope.js";
import type { PmFlowRun, PmRun, PmScope } from "./types.js";

/** The built-in PM flow step that runs the PM ladder. */
const DERIVE_STEP = "derive";

/** The configured PM steps; a config that names none runs the derive turn alone. */
function pmFlowSteps(runtime: KernelRuntime): readonly PmFlowStep[] {
  return runtime.configs.process.pm?.steps ?? DEFAULT_PM_FLOW_STEPS;
}

/**
 * The PM stage as its configured step list: the `derive` step runs the PM
 * ladder, and every other id runs one PM-role agent turn on its own prompt and
 * alias. Steps run in list order, so a config adds an agent before or after the
 * derive turn without a kernel change.
 *
 * A derive result that already blocks the consult (`asked`, `infra`,
 * `exhausted`) ends the flow there; a custom step that dies on infrastructure
 * blocks it too, naming the step. Every other result keeps walking.
 */
export async function runPmFlow(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    cwd: string;
    scope?: PmScope;
    reason?: ArchitectReason;
  },
): Promise<PmFlowRun> {
  let derived: PmRun | undefined;
  reloadConfigsIfChanged(runtime);
  for (const step of pmFlowSteps(runtime)) {
    if (hasStopFile(runtime)) break;
    if (step.id === DERIVE_STEP) {
      const pm = await runPm(runtime, opts);
      if (pm.status !== "done" && pm.status !== "architect") return pm;
      derived = pm;
      continue;
    }
    const blocked = await runPmFlowStep(runtime, opts, step);
    if (blocked) return blocked;
  }
  if (!derived) {
    throw new Error(
      `the PM flow names no "${DERIVE_STEP}" step to derive tasks`,
    );
  }
  return derived;
}

/**
 * One config-only PM step: an ordinary PM-role turn whose prompt reads the
 * same plan and task facts the derive turn reads. Only an infrastructure stop
 * is the flow's problem; any delivered outcome is the step's own record.
 */
async function runPmFlowStep(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    cwd: string;
    scope?: PmScope;
    reason?: ArchitectReason;
  },
  step: PmFlowStep,
): Promise<PmFlowRun | undefined> {
  reloadConfigsIfChanged(runtime);
  const fresh =
    pmFlowSteps(runtime).find((entry) => entry.id === step.id) ?? step;
  const scope = opts.scope ?? GOAL_PM_SCOPE;
  const owned = scopePlanFile(runtime, scope);
  const plansBefore = await snapshotPlans(runtime, [owned]);
  const previous = await previousPlanBaseline(runtime, opts.iteration);
  const previousScope = previous?.plans.filter(
    (plan) => plan.rel === owned.rel,
  );
  const { tasks } = await readTasks(runtime);
  const epic = scopeEpic(scope);
  const launch: SessionLaunch = {
    step: fresh.id,
    iteration: opts.iteration,
    ...(epic ? { epic } : {}),
    ...(opts.reason ? { reason: opts.reason } : {}),
  };
  const records = await runtime.store.listRecords();
  const { target, session, priorSessionDropped } = await agentSession(
    runtime,
    launch,
    records,
    (prior) => ({
      ...resolveTurn(
        runtime,
        fresh.prompt!,
        resolveRoleAlias(fresh, runtime.configs.run.aliases)!,
        undefined,
        prior,
      ),
      ...repairFields(fresh),
    }),
  );
  const settle = canReuseNextIteration(runtime.configs.process, launch)
    ? compactForReuse(runtime)
    : undefined;
  const result = await runAgentTurn(runtime, {
    target,
    ...(session ? { session } : {}),
    ...(priorSessionDropped ? { priorSessionDropped: true } : {}),
    ...(settle ? { settle } : {}),
    cwd: opts.cwd,
    meta: {
      iteration: opts.iteration,
      step: fresh.id,
      round: 1,
      ...(epic ? { architect: epic } : {}),
    },
    vars: pmTurnVars(runtime, opts, {
      mode: "derive",
      planList: formatPlanList(
        plansBefore
          .filter((before) => before.exists)
          .map((before) => before.plan),
      ),
      planDiff: planDiffPrompt(
        plansBefore,
        previousScope ?? null,
        planDiffIgnoredSlugs(opts.state),
      ),
      tasks,
      repair: "",
      ...NO_TURN_INPUTS,
    }),
    expectation: "any",
    outcomeSchema: generalOutcomeSchema,
    ...(fresh.prompt === "pm" ? { appendTemplates: ["pm-mode"] } : {}),
  });
  const stop = result.record.stop;
  if (stop?.kind === "infra" && !result.outcome) {
    return { status: "step-infra", step: fresh.id, stop };
  }
  return undefined;
}

/**
 * One saga's PM stage: every epic's own PM, then the top PM. The top runs last
 * so it sees the epic tasks and can wire the cross-epic DAG; a scope that
 * blocks the consult ends the stage there, and an `architect` exit from any
 * scope carries every unfixed finding to the boundary.
 */
export async function runScopedPmFlow(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    cwd: string;
    reason?: ArchitectReason;
  },
  scopes: readonly PmScope[],
): Promise<PmFlowRun> {
  const findings: string[] = [];
  const rungs: PmRun["rungs"] = [];
  let lastDone: Extract<PmRun, { status: "done" }> | undefined;
  for (const scope of scopes) {
    if (hasStopFile(runtime)) break;
    const run = await runPmFlow(runtime, { ...opts, scope });
    if (run.status === "done") {
      lastDone = run;
      rungs.push(...run.rungs);
      continue;
    }
    if (run.status === "architect") {
      findings.push(...run.findings);
      rungs.push(...run.rungs);
      continue;
    }
    return run;
  }
  if (findings.length > 0) {
    return { status: "architect", findings: [...new Set(findings)], rungs };
  }
  if (!lastDone) {
    throw new Error("the PM stage ran no scope");
  }
  return { status: "done", outcome: lastDone.outcome, rungs };
}
