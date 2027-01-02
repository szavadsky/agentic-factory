/** `factory validate`'s read of a delivered outcome from a launch folder's facts. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../core/fs-retry.js";
import {
  flowStepOutcomeContract,
  OutcomeInvalidError,
  parseOutcomeDetailed,
  processStepOutcomeContract,
  type StepOutcomeContract,
} from "../outcome.js";
import { queuedTaskFindings } from "../execution-review-validation.js";
import { generalOutcomeSchema, taskOutcomeSchema } from "../outcome-schemas.js";
import { outputKindForName } from "../output-kind.js";
import { resolvePlan } from "../plan-file.js";
import { turnFlowStep } from "../pending-signal.js";
import { validatePmTurn } from "../pm/turn-check.js";
import type { PmCheck, PmHistory } from "../pm/turn-check-types.js";
import type { PlanSnapshot } from "../pm/types.js";
import { createFolderStore } from "../store.js";
import type { Outcome } from "../types.js";
import { narrowingAdvisories } from "./advisory.js";
import { acceptanceFindings, planEditFindings } from "./checks.js";
import { decodeFacts, unpackPlanText } from "./facts-io.js";
import { taskOriginals } from "./task-originals.js";
import type { AcceptanceFacts, StepEnv, StoredPlanSnapshot } from "./types.js";

function factsEnv(
  facts: AcceptanceFacts,
  goalDir: string,
  recordsDir?: string,
): StepEnv {
  return {
    store: createFolderStore(
      goalDir,
      undefined,
      facts.process.taskTypes ?? {},
      undefined,
      recordsDir,
    ),
    configs: { process: facts.process },
    paths: { goalDir, goalCheckout: facts.goalCheckout },
    limits: { parkAmends: facts.parkAmends },
  };
}

/** The contract the kernel checks this turn's outcome with. */
async function factsOutcomeContract(
  env: StepEnv,
  facts: AcceptanceFacts,
): Promise<StepOutcomeContract> {
  // Config-only steps (a custom PM flow step) resolve from no flow by id.
  if (facts.generalSchema) {
    return {
      schema: generalOutcomeSchema,
      expectation: "any",
      extraFields: [],
    };
  }
  const { process } = env.configs;
  // The turn's output kind says whether it answered a signal: a stuck target
  // the flow also lists is otherwise an ordinary step.
  const settler = facts.output === "settler";
  const slug = facts.slug;
  if (slug && fs.existsSync(path.join(facts.goalDir, "tasks", `${slug}.md`))) {
    const task = await env.store.readTask(slug);
    const flow = task ? process.flows[task.flow] : undefined;
    const step = flow && turnFlowStep(flow, facts.step, settler);
    if (task && step) {
      return flowStepOutcomeContract(
        step,
        task.kind,
        taskOutcomeSchema(task, process.taskTypes),
        settler ? "settler" : undefined,
      );
    }
  }
  return processStepOutcomeContract(facts.step, process, settler);
}

/**
 * The PM rung check on a scratch copy of the goal: the ladder restores what a
 * turn may not change before judging the rest, and a self-check must not.
 */
async function scratchFindings(
  facts: AcceptanceFacts,
  check: PmCheck,
  outcome: Outcome,
  history: PmHistory,
): Promise<string[]> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "factory-accept-"));
  try {
    const goalDir = path.join(scratch, path.basename(facts.goalDir));
    const records = path.join(facts.goalDir, "records");
    fs.cpSync(facts.goalDir, goalDir, {
      recursive: true,
      filter: (source) => source !== records,
    });
    const env = factsEnv(facts, goalDir, path.join(scratch, "records"));
    const { introduced } = await validatePmTurn(env, check, outcome, history);
    return introduced.map((finding) =>
      finding.replaceAll(goalDir, facts.goalDir),
    );
  } finally {
    removeTreeSync(scratch);
  }
}

/**
 * The rung's findings over the task texts the folder can prove. A file it
 * cannot judge is read once as untouched and once as edited: only findings
 * that hold either way are the self-check's to report.
 */
async function pmRungFindings(
  facts: AcceptanceFacts,
  pm: NonNullable<AcceptanceFacts["pm"]>,
  outcome: Outcome,
): Promise<{ findings: string[]; advisories: string[] }> {
  const { snapshot, asEdited, unjudged, unreadFolds } = taskOriginals(
    pm.check.taskSnapshot,
    pm.taskDigests,
    await factsEnv(facts, facts.goalDir).store.tasks.texts(),
    facts.process.taskTypes,
  );
  const judge = (taskSnapshot: Map<string, string>) =>
    scratchFindings(
      facts,
      {
        ...pm.check,
        taskSnapshot,
        ...(pm.check.mode === "stall" ? { unreadFolds } : {}),
      },
      outcome,
      pm.history,
    );
  let findings = await judge(snapshot);
  if (asEdited) {
    const either = new Set(await judge(asEdited));
    findings = findings.filter((finding) => either.has(finding));
  }
  const advisories = unjudged.map(
    (slug) =>
      `tasks/${slug}.md not judged: the folder holds it with the records root withheld and no digest; the kernel judges it`,
  );
  if (pm.check.mode === "stall") {
    advisories.push(
      ...[...unreadFolds].map(
        (slug) =>
          `tasks/${slug}.md fold not judged: the text before the turn is withheld; the kernel judges whether the fold kept it`,
      ),
    );
  }
  return { findings, advisories };
}

function hydrateFacts(facts: AcceptanceFacts): AcceptanceFacts {
  if (!facts.pm) return facts;
  const stored = facts.pm.check
    .plansBefore as unknown as readonly StoredPlanSnapshot[];
  const plansBefore: PlanSnapshot[] = stored.map((entry) => ({
    plan: resolvePlan(facts.goalDir, entry.scope),
    exists: entry.exists,
    text: unpackPlanText(entry.packedText),
  }));
  return {
    ...facts,
    pm: {
      ...facts.pm,
      check: { ...facts.pm.check, plansBefore },
    },
  };
}

/** The findings the kernel's post-turn read would raise on `text`. */
export async function acceptDelivery(
  factsFile: string,
  text: string,
): Promise<{ findings: string[]; advisories: string[] }> {
  const facts = decodeFacts(fs.readFileSync(factsFile, "utf8"));
  const hydrated = hydrateFacts(facts);
  const env = factsEnv(hydrated, hydrated.goalDir);
  const contract = await factsOutcomeContract(env, hydrated);
  const schema = contract.schema;
  let parsed: { outcome: Outcome; advisories: string[] };
  try {
    parsed = parseOutcomeDetailed(text, schema);
  } catch (err) {
    if (!(err instanceof OutcomeInvalidError)) throw err;
    return { findings: err.findings, advisories: [] };
  }
  const outcome = parsed.outcome;
  const turn: AcceptanceFacts = {
    ...hydrated,
    ...(contract.output !== undefined ? { output: contract.output } : {}),
    ...(contract.expectation !== undefined
      ? { expectation: contract.expectation }
      : {}),
    ...(contract.taskKind !== undefined ? { taskKind: contract.taskKind } : {}),
  };
  const rung = hydrated.pm
    ? await pmRungFindings(hydrated, hydrated.pm, outcome)
    : { findings: [], advisories: [] };
  const kind =
    contract.output !== undefined
      ? outputKindForName(contract.output, contract.schema)
      : undefined;
  const findings = [
    ...(await acceptanceFindings(env, turn, outcome, kind)),
    ...planEditFindings(hydrated.planEdit, outcome),
    ...rung.findings,
  ];
  // Facts in the older form carry no offer and earn no note.
  const advisories = [
    ...parsed.advisories,
    ...rung.advisories,
    ...(hydrated.offer
      ? narrowingAdvisories(text, {
          ...hydrated.offer,
          outcomeSchema: schema,
        })
      : []),
  ];
  return { findings, advisories };
}

/**
 * A task file in an execution review's queue, judged with the whole queue
 * against the goal's live tasks and plan; undefined for any other file.
 */
export async function acceptQueuedTask(
  factsFile: string,
  file: string,
): Promise<string[] | undefined> {
  const facts = decodeFacts(fs.readFileSync(factsFile, "utf8"));
  const check = facts.checks.find((entry) => entry.kind === "execution-review");
  if (
    check === undefined ||
    path.dirname(file) !== path.resolve(check.queueDir)
  )
    return undefined;
  return queuedTaskFindings(factsEnv(facts, facts.goalDir), check);
}
