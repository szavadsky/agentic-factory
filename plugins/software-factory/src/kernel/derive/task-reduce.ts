/** Persisted records become engine events here, and nowhere else. */
import { DEV_PIPELINE_STEP } from "../dev-cicd-types.js";
import { CLEANLINESS_STEP, TECH_LEAD_STEP } from "../steps.js";
import type { FlowDefinition, StepRecord, TaskFile } from "../types.js";
import {
  advance,
  compileFlow,
  initialState,
  project,
  reduction,
} from "./engine.js";
import type { FlowEvent } from "./engine-types.js";
import { revisionStart, terminalFactFromRecords } from "./facts.js";
import type { TaskReduction } from "./types.js";

/** Steps whose meaning is fixed regardless of who ran them. */
const SCRIPT_EVENTS: Record<string, FlowEvent["kind"]> = {
  commit: "commit",
  "base-advance": "base-advance",
  sync: "sync",
  checks: "gate",
  merge: "landing",
  "merge-checks": "free",
  [CLEANLINESS_STEP]: "cleanliness",
  debt: "free",
  setup: "free",
  "pm-validate": "free",
  "pm-item-decision": "free",
  [DEV_PIPELINE_STEP]: "free",
};

/** Translate one persisted record into the event the flow engine expects. */
export function decodeFlowEvent(
  definition: FlowDefinition,
  record: StepRecord,
): FlowEvent {
  const scripted = SCRIPT_EVENTS[record.step];
  if (scripted) return { kind: scripted, record };
  if (record.actor === "agent") return { kind: "turn", record };
  if (record.actor !== "script") return { kind: "free", record };
  // A clean head merge needed no turn but still settles the conflict.
  return {
    kind: record.step === definition.on?.conflict?.id ? "resolved" : "script",
    record,
  };
}

/** One task's reduction: fold its owned records through the pure flow engine. */
export function reduceTask(
  task: TaskFile,
  records: StepRecord[],
  definition: FlowDefinition,
): TaskReduction {
  const owned = records.slice(revisionStart(task.revision, records));
  const flow = compileFlow(definition, task);
  let state = initialState(
    flow,
    terminalFactFromRecords(owned, task.slug, task.kind),
  );
  for (const record of owned)
    if (record.step !== TECH_LEAD_STEP)
      state = advance(flow, state, decodeFlowEvent(definition, record));
  state = project(
    flow,
    state,
    owned.findLast((record) => record.endedAt),
  );
  // A revision bump keeps the branch and its work: read the whole history.
  const started = records.some(
    (record) => record.actor === "agent" && record.step !== TECH_LEAD_STEP,
  );
  return reduction(state, started);
}
