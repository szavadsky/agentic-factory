/** Rendering the first prompt and starting one agent turn. */

import type { z } from "zod";
import { startRunWaitMeter } from "../../core/run-budget.js";
import { reportsUsage } from "../../harness/usage.js";
import { turnFacts } from "../acceptance/facts.js";
import { snapshotPlan } from "../architect-session.js";
import {
  allowsStandaloneUpscope,
  deliverablesForStep,
} from "../invocation-schema.js";
import { outcomeExampleVar } from "../outcome-example.js";
import { generalOutcomeSchema } from "../outcome-schemas.js";
import { DEFAULT_REPAIR_PROMPT } from "../prompt-flow-names.js";
import {
  defineLazyPromptVar,
  firstAskFragment,
  type PromptVariant,
} from "../prompts.js";
import type { KernelRuntime, Outcome, TurnRecord } from "../types.js";
import { outcomeSchema, resolveTurnTimeouts } from "../types.js";
import { callChain, deliverableOf, measurePack } from "./chain.js";
import { LaunchBaseline } from "./launch-baseline.js";
import {
  currentHeadCommit,
  LaunchFolderSession,
  launchIdentityFor,
  launchIdentityKey,
} from "./launch-folder.js";
import { ensureLaunchFoldersExcluded } from "./launch-folder-store.js";
import type { ReferencedChange } from "./launch-folder-types.js";
import { deliverableTargetsFor } from "./launch-folder-validation.js";
import { definePreparedContextVars } from "./prepared-context.js";
import { turnAskMapper } from "./turn-asks.js";
import type {
  AgentTurnSpec,
  AgentTurnState,
  ChainInstruction,
  TurnPreparation,
} from "./types.js";

function invocationContractFor(
  spec: AgentTurnSpec,
  outputSchema: z.ZodType<Outcome>,
) {
  return {
    step: spec.meta.step,
    prompt: spec.target.prompt,
    ...(spec.output !== undefined
      ? { output: spec.output.name }
      : spec.expectation !== undefined
        ? { expectation: spec.expectation }
        : {}),
    outcomeSchema: outputSchema,
    isTaskStep: Boolean(spec.meta.slug),
    ...(spec.taskKind !== undefined ? { taskKind: spec.taskKind } : {}),
    ...(spec.lastCall !== undefined ? { lastCall: spec.lastCall } : {}),
    extraFields: turnExtraOutcomeFields(spec),
    ...(spec.vars.epics_attributable === undefined
      ? {}
      : { epicsAttributable: spec.vars.epics_attributable === "true" }),
    deliverables: deliverablesForStep(spec.meta.step, spec.target.prompt),
  };
}

export function turnExtraOutcomeFields(spec: AgentTurnSpec): readonly string[] {
  const fields = new Set([
    ...(spec.exampleFields ?? []),
    ...(spec.extraOutcomeFields ?? []),
  ]);
  if (spec.vars.upscope_ask) fields.add("upscope");
  return [...fields];
}

/** Whether this turn is asked for the standalone `upscope` answer. */
export function turnAsksStandaloneUpscope(spec: AgentTurnSpec): boolean {
  return allowsStandaloneUpscope({
    isTaskStep: Boolean(spec.meta.slug),
    extraFields: turnExtraOutcomeFields(spec),
  });
}

function appendCauseMessages(
  appendMessages: readonly string[] | undefined,
  instruction: ChainInstruction,
): ChainInstruction {
  const messages = (appendMessages ?? [])
    .map((message) => message.trim())
    .filter((message) => message.length > 0);
  if (messages.length === 0) return instruction;
  const suffix = messages.join("\n\n");
  const append = (prompt: string): string => `${prompt.trimEnd()}\n\n${suffix}`;
  const { denovoPrompt } = instruction;
  return {
    ...instruction,
    prompt: append(instruction.prompt),
    ...(denovoPrompt !== undefined
      ? { denovoPrompt: () => append(denovoPrompt()) }
      : {}),
  };
}

function makeTurnPromptFor(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  prompts: KernelRuntime["prompts"],
  renderVars: Record<string, unknown>,
  mapAsk: ReturnType<typeof turnAskMapper>,
  baseline: LaunchBaseline,
): TurnPreparation["promptFor"] {
  const resumedEligible =
    spec.session !== undefined && spec.foreignSession !== true;
  const appendTemplateList = spec.appendTemplates ?? [];
  const appendTemplates = appendTemplateList
    .map((template) => prompts.render(template, renderVars))
    .join("\n\n");
  const appendTemplatePlaceholders = [
    ...new Set(
      appendTemplateList.flatMap((template) =>
        prompts.placeholders(template, renderVars),
      ),
    ),
  ];
  const askForVariant = (
    variant: PromptVariant,
    note?: string,
    changes?: readonly ReferencedChange[],
    inlineOnly = false,
  ): ChainInstruction => {
    const fragment = firstAskFragment(
      runtime.prompts,
      spec.target.prompt,
      variant,
    );
    return {
      ...mapAsk(
        fragment,
        () => prompts.render(fragment, renderVars),
        note,
        inlineOnly
          ? []
          : [
              ...new Set([
                ...prompts.placeholders(fragment, renderVars),
                ...appendTemplatePlaceholders,
              ]),
            ],
        changes,
        appendTemplates,
      ),
      onDelivered: baseline.onDelivered,
    };
  };
  const causeMessages = [...(spec.appendMessages ?? [])];
  return (
    resumes: boolean,
    note?: string,
    hadPrior?: boolean,
  ): ChainInstruction => {
    if (resumes && resumedEligible) {
      const resumed = askForVariant("resumed", note, baseline.changes());
      return appendCauseMessages(causeMessages, {
        prompt: resumed.prompt,
        onDelivered: resumed.onDelivered,
        // Lazy: rendering writes the ask's files into the shared step folder.
        // Fallback-to-initial evidence must not pollute the shared launch
        // folder's resumed delta, so a bare-prompt denovo stays inline.
        denovoPrompt: () => {
          const denovoFragment = firstAskFragment(
            runtime.prompts,
            spec.target.prompt,
            "resumed-denovo",
          );
          const denovoInline =
            !spec.target.prompt.includes("/") &&
            denovoFragment === spec.target.prompt;
          return askForVariant("resumed-denovo", note, undefined, denovoInline)
            .prompt;
        },
      });
    }
    const hasPrior =
      spec.foreignSession !== true &&
      (hadPrior === true ||
        spec.session !== undefined ||
        spec.droppedSession !== undefined ||
        spec.priorSessionDropped === true);
    const variant: PromptVariant = hasPrior ? "resumed-denovo" : "initial";
    return appendCauseMessages(causeMessages, askForVariant(variant, note));
  };
}

/** Renders the first prompt and snapshots the plan it must compare against. */
async function prepareTurn(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  started: TurnRecord,
): Promise<TurnPreparation> {
  const { timeouts: aliasTimeouts } = spec.target;
  const renderVars: Record<string, unknown> = {};
  const outputSchema =
    spec.output?.schema ?? spec.outcomeSchema ?? outcomeSchema;
  // The first ask and every repair show the same filled example, narrowed
  // to the fields this step delivers.
  defineLazyPromptVar(renderVars, "outcome_schema", () =>
    outcomeExampleVar(
      spec.target.prompt,
      spec.output ?? spec.expectation ?? "any",
      outputSchema,
      turnExtraOutcomeFields(spec),
    ),
  );
  // The ask is selected per leg: a resumed session renders the role's
  // top/resumed template when one exists, while fresh and dropped-session
  // legs render the bare initial/messages template. A foreign session never
  // resumes. Both variants are memoized so each leg reuses its render.
  const prompts = runtime.prompts.child(spec.vars);
  const identity = launchIdentityFor(runtime, spec.meta);
  // Read once before the first attempt: a repair turn compares against the
  // pre-turn plan, not the first attempt's. The bottom-up report pass asks only
  // for the upward brief; its plan edit belongs to the top-down direction pass.
  const planEdit =
    spec.expectation === "architect" && spec.vars.pass !== "report"
      ? {
          path: spec.vars.plan_path,
          before: snapshotPlan(spec.vars.plan_path),
          who: spec.meta.step === "subarchitect" ? "subarchitect" : "architect",
        }
      : undefined;
  const facts = await turnFacts(runtime, {
    step: spec.meta.step,
    slug: spec.meta.slug,
    generalSchema:
      spec.output === undefined && spec.outcomeSchema === generalOutcomeSchema,
    ...(spec.output !== undefined
      ? { output: spec.output.name }
      : spec.expectation !== undefined
        ? { expectation: spec.expectation }
        : {}),
    lastCall: spec.lastCall,
    standaloneUpscope: turnAsksStandaloneUpscope(spec),
    ...(spec.taskKind !== undefined ? { taskKind: spec.taskKind } : {}),
    checks: spec.checks,
    planEdit,
    pmCheck: spec.pmCheck,
  });
  await ensureLaunchFoldersExcluded(spec.cwd);
  const launchFolder = new LaunchFolderSession({
    runtime,
    facts,
    identity,
    step: spec.meta.step,
    promptName: spec.target.prompt,
    outcomePath: started.outcomePath,
    cwd: spec.cwd,
    meta: spec.meta,
    head: await currentHeadCommit(spec.cwd),
    library: prompts,
    invocationContract: invocationContractFor(spec, outputSchema),
    deliverableTargets: deliverableTargetsFor(
      spec.meta.step,
      spec.target.prompt,
      spec.vars,
    ),
  });
  renderVars.outcome_path = launchFolder.outcomePath;
  defineLazyPromptVar(
    renderVars,
    "outcome_schema_path",
    () => launchFolder.outcomeSchemaPath,
  );
  renderVars.validate_cmd = launchFolder.validationCommand;
  const readTurnVar = (name: string): unknown => {
    if (Object.hasOwn(renderVars, name)) return renderVars[name];
    if (Object.hasOwn(spec.vars, name)) return spec.vars[name];
    return name in prompts.defaults ? prompts.defaults[name] : undefined;
  };
  definePreparedContextVars(renderVars, {
    folderPath: launchFolder.folderPath,
    step: spec.meta.step,
    read: readTurnVar,
  });
  let cachedValues: Record<string, unknown> | undefined;
  const turnValues = (): Record<string, unknown> => {
    cachedValues ??= {
      ...prompts.defaults,
      ...spec.vars,
      ...renderVars,
    };
    return cachedValues;
  };
  const baseline = new LaunchBaseline({
    recordsDir: runtime.paths.recordsDir,
    identity,
    key: launchIdentityKey(identity),
    vars: spec.vars,
    folderPath: launchFolder.folderPath,
    step: spec.meta.step,
  });
  const mapAsk = turnAskMapper(turnValues, launchFolder);
  const promptFor = makeTurnPromptFor(
    runtime,
    spec,
    prompts,
    renderVars,
    mapAsk,
    baseline,
  );
  const pack = await measurePack(runtime, spec);
  const timeouts = resolveTurnTimeouts([aliasTimeouts, spec.timeouts]);
  return {
    promptFor,
    launchFolder,
    baseline,
    pack,
    timeouts,
    facts,
  };
}

export async function startTurnState(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  started: TurnRecord,
): Promise<AgentTurnState> {
  const activeRun = startRunWaitMeter(spec.waitsPath);
  const prep = await prepareTurn(runtime, spec, started);
  const derivedSpec: AgentTurnSpec = {
    ...spec,
    launchFolder: prep.launchFolder.folderPath,
  };
  const first = await callChain(
    runtime,
    derivedSpec,
    started.outcomePath,
    prep.timeouts,
    0,
    prep.promptFor,
    derivedSpec.session,
    derivedSpec.droppedSession,
  );
  const requestedRepairs =
    spec.repairTurns ?? runtime.configs.process.reminders ?? 1;
  return {
    runtime,
    spec: derivedSpec,
    started,
    activeRun,
    outcomePath: started.outcomePath,
    ...prep,
    ...(first.firstDispatch ? { dispatch: first.firstDispatch } : {}),
    deliverable: deliverableOf(spec),
    repairPrompt:
      spec.target.repairPrompt ??
      runtime.configs.process.repairPrompt ??
      DEFAULT_REPAIR_PROMPT,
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
    advisories: [],
  };
}
