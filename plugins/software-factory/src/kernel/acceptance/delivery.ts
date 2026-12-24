/** `factory validate`'s read of a delivered outcome from a launch folder's facts. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  flowStepOutcomeContract,
  OutcomeInvalidError,
  parseOutcome,
  processStepOutcomeContract,
} from "../outcome.js";
import { flattenJsonSchema } from "../invocation-schema.js";
import type { JsonNode } from "../json-schema-types.js";
import { generalOutcomeSchema, taskOutcomeSchema } from "../outcome-schemas.js";
import { resolvePlan } from "../plan-file.js";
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

/** The schema the kernel parses this turn's outcome with. */
async function factsOutcomeSchema(env: StepEnv, facts: AcceptanceFacts) {
  // Config-only steps (a custom PM flow step) resolve from no flow by id.
  if (facts.generalSchema) return generalOutcomeSchema;
  const { process } = env.configs;
  const slug = facts.slug;
  if (slug && fs.existsSync(path.join(facts.goalDir, "tasks", `${slug}.md`))) {
    const task = await env.store.readTask(slug);
    const step = task
      ? process.flows[task.flow]?.steps.find((s) => s.id === facts.step)
      : undefined;
    if (task && step) {
      return flowStepOutcomeContract(
        step,
        task.kind,
        taskOutcomeSchema(task, process.taskTypes),
      ).schema;
    }
  }
  return processStepOutcomeContract(facts.step, process).schema;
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
    fs.rmSync(scratch, { recursive: true, force: true });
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

function baseOutcomeSchema(schema: z.ZodType<Outcome>): JsonNode {
  return flattenJsonSchema(
    z.toJSONSchema(schema, { io: "input" }) as Parameters<
      typeof flattenJsonSchema
    >[0],
  );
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
  const schema = await factsOutcomeSchema(env, hydrated);
  let outcome: Outcome;
  try {
    outcome = parseOutcome(text, schema);
  } catch (err) {
    if (!(err instanceof OutcomeInvalidError)) throw err;
    return { findings: err.findings, advisories: [] };
  }
  const rung = hydrated.pm
    ? await pmRungFindings(hydrated, hydrated.pm, outcome)
    : { findings: [], advisories: [] };
  const findings = [
    ...(await acceptanceFindings(env, hydrated, outcome)),
    ...planEditFindings(hydrated.planEdit, outcome),
    ...rung.findings,
  ];
  const narrowing = hydrated.narrowing
    ? { base: baseOutcomeSchema(schema), narrowed: hydrated.narrowing.narrowed }
    : undefined;
  const advisories = [
    ...rung.advisories,
    ...(narrowing ? narrowingAdvisories(text, narrowing) : []),
  ];
  return { findings, advisories };
}
