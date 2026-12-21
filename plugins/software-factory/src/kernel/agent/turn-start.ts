/** Rendering the first prompt and starting one agent turn. */

import { reportsUsage } from "../../harness/usage.js";
import { snapshotPlan } from "../architect-session.js";
import { outcomeExampleVar } from "../outcome-example.js";
import { outcomeSchemaPathForGoal } from "../outcome-schemas.js";
import { defineLazyPromptVar, firstAskFragment } from "../prompts.js";
import type { KernelRuntime, TurnRecord } from "../types.js";
import { outcomeSchema, resolveTurnTimeouts } from "../types.js";
import { callChain, deliverableOf, measurePack } from "./chain.js";
import { turnAskMapper, withMappedSteerSession } from "./turn-asks.js";
import { retireTurnMaps } from "./turn-map-file.js";
import type {
  AgentTurnSpec,
  AgentTurnState,
  ChainInstruction,
  ChainResult,
  TurnPreparation,
} from "./types.js";

export function turnExtraOutcomeFields(spec: AgentTurnSpec): readonly string[] {
  const fields = new Set([
    ...(spec.exampleFields ?? []),
    ...(spec.extraOutcomeFields ?? []),
  ]);
  if (spec.vars.upscope_ask) fields.add("upscope");
  return [...fields];
}

/** Renders the first prompt and snapshots the plan it must compare against. */
async function prepareTurn(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  started: TurnRecord,
): Promise<TurnPreparation> {
  const { timeouts: aliasTimeouts } = spec.target;
  const renderVars: Record<string, unknown> = {
    outcome_path: started.outcomePath,
  };
  // The first ask and every repair show the same filled example, narrowed
  // to the fields this step delivers.
  defineLazyPromptVar(renderVars, "outcome_schema", () =>
    outcomeExampleVar(
      spec.target.prompt,
      spec.expectation,
      spec.outcomeSchema ?? outcomeSchema,
      turnExtraOutcomeFields(spec),
    ),
  );
  defineLazyPromptVar(renderVars, "outcome_schema_path", () =>
    outcomeSchemaPathForGoal(
      spec.outcomeSchema ?? outcomeSchema,
      runtime.paths?.goalDir,
    ),
  );
  // The ask is selected per leg: a resumed session renders the role's
  // top/resumed template when one exists, while fresh and dropped-session
  // legs render the bare initial/messages template. A foreign session never
  // resumes. Both variants are memoized so each leg reuses its render.
  const prompts = runtime.prompts.child(spec.vars);
  const turnMaps: string[] = [];
  let cachedValues: Record<string, unknown> | undefined;
  const turnValues = (): Record<string, unknown> => {
    cachedValues ??= {
      ...prompts.defaults,
      ...spec.vars,
      ...renderVars,
    };
    return cachedValues;
  };
  const resumedEligible =
    spec.session !== undefined && spec.foreignSession !== true;
  const mapAsk = turnAskMapper(
    turnValues,
    {
      outcomePath: started.outcomePath,
      cwd: spec.cwd,
      step: spec.meta.step,
      promptName: spec.target.prompt,
    },
    (mapPath) => turnMaps.push(mapPath),
    prompts,
  );
  const promptFor = (resumes: boolean, note?: string): ChainInstruction => {
    const fragment =
      resumes && resumedEligible
        ? firstAskFragment(runtime.prompts, spec.target.prompt, true)
        : spec.target.prompt;
    return mapAsk(fragment, () => prompts.render(fragment, renderVars), note);
  };
  const pack = await measurePack(runtime, spec);
  const timeouts = resolveTurnTimeouts([aliasTimeouts, spec.timeouts]);
  // The plan snapshot is taken once before the first attempt, so the repair
  // turn compares against the pre-turn plan, not the first attempt's.
  const planWho =
    spec.meta.step === "subarchitect" ? "subarchitect" : "architect";
  const planBefore =
    spec.expectation === "architect" ? snapshotPlan(spec.vars.plan_path) : null;
  return {
    promptFor,
    turnMaps,
    pack,
    timeouts,
    planWho,
    planBefore,
  };
}

export async function startTurnState(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  started: TurnRecord,
): Promise<AgentTurnState> {
  const prep = await prepareTurn(runtime, spec, started);
  // The wrapped spec is what the state keeps, so overflow retries and
  // repairs steer through this turn's maps too.
  const derivedSpec = withMappedSteerSession(
    spec,
    started.outcomePath,
    prep.turnMaps,
    runtime.prompts.child(spec.vars),
  );
  let first: ChainResult;
  try {
    first = await callChain(
      runtime,
      derivedSpec,
      started.outcomePath,
      prep.timeouts,
      0,
      prep.promptFor,
      derivedSpec.session,
      derivedSpec.droppedSession,
    );
  } catch (error) {
    // No turn state exists yet for the caller to retire prep.turnMaps
    // through: a later leg's render threw after an earlier leg published
    // its map. Retire only this turn's maps; a retirement failure must
    // not hide the failure that stopped the chain.
    try {
      retireTurnMaps(prep.turnMaps);
    } catch {
      // The chain's own failure stays the reported cause.
    }
    throw error;
  }
  const requestedRepairs =
    spec.repairTurns ?? runtime.configs.process.reminders ?? 1;
  return {
    runtime,
    spec: derivedSpec,
    started,
    outcomePath: started.outcomePath,
    ...prep,
    ...(first.firstDispatch ? { dispatch: first.firstDispatch } : {}),
    deliverable: deliverableOf(spec),
    repairPrompt:
      spec.target.repairPrompt ??
      runtime.configs.process.repairPrompt ??
      "delivery-repair",
    maxRepairs: Math.max(0, Math.floor(requestedRepairs)),
    repairs: 0,
    outcomeSettled: false,
    outcomeAbsent: false,
    repairFindings: [],
    asks: [],
    lastResult: first.result,
    attempts: first.attempts,
    stop: first.result.stop,
    usage: first.usage,
    served: first.served ?? [],
    servedOpen: first.served !== undefined || !reportsUsage(first.usage),
    session: first.result.session,
    text: first.result.text,
    tierIndex: first.endIndex,
    outcome: null,
    findings: [],
  };
}
