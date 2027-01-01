import { runAgentTurn } from "./agent.js";
import { agentSession, compactForReuse } from "./agent-session.js";
import { contextPackRelPath } from "./context-pack.js";
import type { PackSection } from "./context-pack/types.js";
import { boundaryTarget } from "./flow-context.js";
import {
  classifyTurn,
  outageStopOf,
  runWithOutageRetry,
} from "./outage-retry.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { outcomeExampleVar } from "./outcome-example.js";
import { outcomeSchemaPathForGoal } from "./outcome-schemas.js";
import { packPreparerOutcomeSchema } from "./pack-prep-outcome.js";
import type { PackPreparerReport } from "./pack-prep-types.js";
import { canReuseNextIteration } from "./session-policy.js";
import type { ArchitectReason, KernelRuntime, Outcome } from "./types.js";

/** Agent step of the pack-preparer boundary turn; slug-less, outside task turn counts. */
export const PACK_PREP_STEP = "packprep";

/** The `outcome_schema` example for a pack-preparer turn, including its `packFullSections`. */
function packPreparerOutcomeSchemaVar(): string {
  return outcomeExampleVar("pack-preparer", "any", packPreparerOutcomeSchema);
}

/** The preparer's full sections; the outcome was parsed with the extended schema. */
export function packFullSectionsOf(outcome: Outcome): PackSection[] {
  return (
    (outcome as Outcome & { packFullSections?: PackSection[] })
      .packFullSections ?? []
  );
}

/**
 * Resolves the configured alias and its fallback alias chain from run config.
 */
function packPreparerAliases(
  runtime: KernelRuntime,
  rootAlias: string,
): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  const walkAliasChain = (aliasName: string) => {
    if (seen.has(aliasName)) return;
    seen.add(aliasName);
    chain.push(aliasName);
    const aliasConfig = runtime.configs.run.aliases[aliasName];
    if (!aliasConfig) return;
    for (const fallback of aliasConfig.fallbacks ?? []) {
      if ("alias" in fallback) {
        walkAliasChain(fallback.alias);
      }
    }
  };
  walkAliasChain(rootAlias);
  return chain;
}

function evaluatePreparerResult(
  result: Awaited<ReturnType<typeof runAgentTurn>>,
): PackPreparerReport {
  const c = classifyTurn(result);
  if (c.kind === "outage") {
    return { infra: outageStopOf(c)! };
  }
  if (c.kind === "ran" && c.outcome.status === "done") {
    return { fullSections: packFullSectionsOf(c.outcome) };
  }
  const outcome = result.outcome;
  if (!outcome) {
    return { failure: "turn produced no outcome" };
  }
  return { failure: `turn declared ${outcome.status}: ${outcome.summary}` };
}

interface PackOptions {
  iteration: number;
  dataRel: string;
  packRel?: string;
  reason?: ArchitectReason;
}

async function runPreparerAlias(
  runtime: KernelRuntime,
  opts: PackOptions,
  alias: string,
  round: number,
): Promise<PackPreparerReport> {
  const launch = {
    step: PACK_PREP_STEP,
    iteration: opts.iteration,
    reason: opts.reason,
  };
  const session = await agentSession(
    runtime,
    launch,
    round === 1 ? await runtime.store.listRecords() : [],
    (prior) => boundaryTarget(runtime, PACK_PREP_STEP, alias, prior),
  );
  const result = await runWithOutageRetry(runtime, () =>
    runAgentTurn(runtime, {
      ...session,
      settle: canReuseNextIteration(runtime.configs.process, launch)
        ? compactForReuse(runtime)
        : undefined,
      cwd: runtime.paths.goalCheckout,
      meta: { iteration: opts.iteration, step: PACK_PREP_STEP, round },
      vars: {
        iteration: String(opts.iteration),
        intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
        plan_path: runtime.store.plans.path,
        context_data_path: runtime.store.pathOf({
          area: "goal",
          rel: opts.dataRel,
        }),
        pack_path: runtime.store.pathOf({
          area: "goal",
          rel: opts.packRel ?? contextPackRelPath(opts.iteration),
        }),
        checkout: runtime.paths.goalCheckout,
        outcome_schema: packPreparerOutcomeSchemaVar(),
        outcome_schema_path: outcomeSchemaPathForGoal(
          packPreparerOutcomeSchema,
          runtime.paths?.goalDir,
        ),
      },
      expectation: KERNEL_TURN_STEPS[PACK_PREP_STEP],
      outcomeSchema: packPreparerOutcomeSchema,
    }),
  );
  return evaluatePreparerResult(result);
}

/**
 * One pack-preparer turn: the cheap agent reads the script's derived status
 * data and the written pack at `pack_path` — the collapsed index of the
 * context pack — and returns the sections the architect needs pasted in
 * full. The preparer tries its alias fallback chain from run config; every
 * failure advances to the next alias. An infrastructure outage stops the
 * chain immediately so the boundary can retry the turn. If all aliases
 * fail, the failure is returned so the boundary can record the glitch and
 * render every section collapsed (summary plus pointer), never whole.
 */
export async function runPackPreparer(
  runtime: KernelRuntime,
  opts: PackOptions,
): Promise<PackPreparerReport> {
  const rootTarget = boundaryTarget(runtime, PACK_PREP_STEP);
  const aliases = packPreparerAliases(runtime, rootTarget.alias);
  let lastFailure = "turn produced no outcome";

  for (let i = 0; i < aliases.length; i++) {
    const report = await runPreparerAlias(runtime, opts, aliases[i]!, i + 1);
    if ("infra" in report) return report;
    if ("fullSections" in report) return report;
    lastFailure = report.failure;
  }
  return { failure: lastFailure };
}
