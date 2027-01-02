/** Persisted records become engine events here, and nowhere else. */
import { deriveWithTaskReducer } from "../src/kernel/derive/run.js";
import type { TaskReduction } from "../src/kernel/derive-types.js";
import {
  revisionStart,
  terminalFactFromRecords,
} from "../src/kernel/derive-task-facts.js";
import { DEV_PIPELINE_STEP } from "../src/kernel/dev-cicd-types.js";
import { PLAN_CHECK_STEP } from "../src/kernel/steps.js";
import type {
  FlowDefinition,
  StepRecord,
  TaskFile,
} from "../src/kernel/types.js";
import {
  advance,
  compileFlow,
  initialState,
  project,
  reduction,
} from "./replay-flow.js";
import type { FlowEvent, FlowState } from "./replay-flow-types.js";
import type { ReplayReducer } from "./replay-oracle-types.js";

const SCRIPT_EVENTS: Record<string, FlowEvent["kind"]> = {
  commit: "commit",
  "base-advance": "base-advance",
  sync: "sync",
  checks: "gate",
  merge: "landing",
  "merge-checks": "free",
  debt: "free",
  setup: "free",
  "pm-validate": "free",
  "pm-item-decision": "free",
  [DEV_PIPELINE_STEP]: "free",
};

function decode(flow: FlowDefinition, record: StepRecord): FlowEvent {
  const script = SCRIPT_EVENTS[record.step];
  if (script) return { kind: script, record };
  if (record.actor === "agent") return { kind: "turn", record };
  if (record.actor !== "script") return { kind: "free", record };
  // A clean head merge needed no turn but still settles the conflict.
  return {
    kind: record.step === flow.on?.conflict?.id ? "resolved" : "script",
    record,
  };
}

function replayTask(
  task: TaskFile,
  records: StepRecord[],
  definition: FlowDefinition,
): { state: FlowState; result: TaskReduction } {
  const owned = records.slice(revisionStart(task.revision, records));
  const flow = compileFlow(definition, task);
  let state = initialState(
    flow,
    terminalFactFromRecords(owned, task.slug, task.kind),
  );
  for (const record of owned)
    if (record.step !== PLAN_CHECK_STEP)
      state = advance(flow, state, decode(definition, record));
  state = project(
    flow,
    state,
    owned.findLast((record) => record.endedAt),
  );
  // A revision bump keeps the branch and its work: read the whole history.
  const started = records.some(
    (r) => r.actor === "agent" && r.step !== PLAN_CHECK_STEP,
  );
  return { state, result: reduction(state, started) };
}

/** The engine under comparison, reachable only from the replay oracle. */
export const compareTaskFlow: ReplayReducer = (
  tasks,
  records,
  flows,
  catalog,
  departures,
) => {
  const holds = new Map<string, string>();
  const state = deriveWithTaskReducer(
    (task, history, flow) => {
      const replayed = replayTask(task, history, flow);
      if (replayed.state.hold !== undefined)
        holds.set(task.slug, replayed.state.hold);
      departures?.set(task.slug, replayed.state.departures);
      return replayed.result;
    },
    tasks,
    records,
    flows,
    catalog,
  );
  for (const [slug, detail] of holds) {
    const task = state.tasks[slug];
    if (!task) continue;
    task.status = "pending";
    task.cause = { kind: "held", detail };
  }
  return state;
};
