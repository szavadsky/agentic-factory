/** Building one hosted epic child's instruction: its own pointers and outcome shape. */

import fs from "node:fs";
import path from "node:path";
import { turnFacts } from "./acceptance/facts.js";
import {
  currentHeadCommit,
  LaunchFolderSession,
  launchIdentityFor,
} from "./agent/launch-folder.js";
import { definePreparedContextVars } from "./agent/prepared-context.js";
import { snapshotPlan } from "./architect-session.js";
import { writeEpicPack } from "./boundary-consult.js";
import { epicTurnKind } from "./boundary-context.js";
import type { SteeredConsult, SteeredConsultOpts } from "./boundary-types.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { outcomeExampleVar } from "./outcome-example.js";
import { kernelStepOutcomeSchema } from "./outcome-schemas.js";
import { resolvePlan } from "./plan-file.js";
import type { KernelRuntime } from "./types.js";

/** The name the architect and the script address one epic's child by. */
function subarchitectName(epic: string): string {
  return `epic-${epic.replace(/[^a-zA-Z0-9_-]+/g, "-")}`;
}

/** Builds one epic child's consult, launch-folder ask and plan snapshot before hosting. */
export async function steeredConsult(
  runtime: KernelRuntime,
  opts: SteeredConsultOpts,
  target: { prompt: string },
  outcomeDir: string,
  epic: string,
): Promise<SteeredConsult> {
  const plan = resolvePlan(runtime.store.goalDir, { kind: "epic", epic });
  const turn = epicTurnKind(opts.records, epic, opts.turn === "relaunch");
  const outcomePath = path.join(outcomeDir, `i${opts.iteration}-${epic}.yaml`);
  fs.rmSync(outcomePath, { force: true });
  // A live child reads its own epic's pack, not the top pack: the steer that
  // is this epic's must not travel through the goal's context.
  const pack = await writeEpicPack(runtime, {
    iteration: opts.iteration,
    epic,
    goalPlanFile: opts.goalPlanFile,
    records: opts.records,
    turn,
    pass: "direction",
    tasks: opts.tasks,
    state: opts.state,
    planText: opts.planText,
    steers: opts.steers.get(epic) ?? [],
    ...(opts.digestPath ? { digestPath: opts.digestPath } : {}),
  });
  const outcomeSchema =
    opts.outcomeSchema ?? kernelStepOutcomeSchema("subarchitect");
  const vars: Record<string, unknown> = {
    turn,
    pass: "direction",
    iteration: String(opts.iteration),
    epic,
    intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    plan_path: plan.path,
    parent_plan_path: opts.goalPlanFile.path,
    checkout: runtime.paths.goalCheckout,
    pack_path: runtime.store.pathOf({ area: "goal", rel: pack.rel }),
    digest_path: opts.digestPath ?? "",
    // The child copies its own epic outcome shape, not the renderer's
    // default implementer example.
    outcome_schema: outcomeExampleVar(
      target.prompt,
      KERNEL_TURN_STEPS.subarchitect,
      outcomeSchema,
    ),
  };
  const planBefore = snapshotPlan(plan.path);
  const facts = await turnFacts(runtime, {
    step: "subarchitect",
    expectation: KERNEL_TURN_STEPS.subarchitect,
    standaloneUpscope: false,
    planEdit: { path: plan.path, before: planBefore, who: "subarchitect" },
  });
  const folder = new LaunchFolderSession({
    runtime,
    facts,
    identity: launchIdentityFor(runtime, {
      step: "subarchitect",
      architect: epic,
    }),
    step: "subarchitect",
    promptName: target.prompt,
    outcomePath,
    cwd: runtime.paths.goalCheckout,
    meta: { iteration: opts.iteration, round: 1, architect: epic },
    head: await currentHeadCommit(runtime.paths.goalCheckout),
    library: runtime.prompts,
    invocationContract: {
      step: "subarchitect",
      prompt: target.prompt,
      expectation: KERNEL_TURN_STEPS.subarchitect,
      outcomeSchema,
      isTaskStep: false,
      deliverables: ["outcome"],
    },
  });
  vars.outcome_path = folder.outcomePath;
  vars.outcome_schema_path = folder.outcomeSchemaPath;
  vars.validate_cmd = folder.validationCommand;
  definePreparedContextVars(vars, {
    folderPath: folder.folderPath,
    step: "subarchitect",
    read: (name) => vars[name] ?? runtime.prompts.defaults[name],
  });
  const prompts = runtime.prompts.child(vars);
  const raw = prompts.render(target.prompt);
  const values = { ...runtime.prompts.defaults, ...vars };
  const prompt = folder.render(
    raw,
    values,
    prompts.placeholders(target.prompt),
  );
  return {
    epic,
    plan,
    planBefore,
    facts: { ...facts, narrowing: folder.narrowing },
    name: subarchitectName(epic),
    outcomePath: folder.outcomePath,
    prompt,
    promptBytes: Buffer.byteLength(prompt, "utf8"),
    folderPath: folder.folderPath,
    schemaNotes: folder.schemaNotes,
    shownConcerns: pack.shownConcerns,
  };
}
