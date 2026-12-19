/**
 * One launch as a statechart: iterations until done, blocked, stop or limit.
 * Replaces the sequencing in `launch-goal.ts` (runGoal), `launch-phases.ts`
 * (prepareIteration/runIteration) and `dispatch-end.ts` (waveEnd,
 * runRecoveryStages). The work itself stays in existing kernel functions,
 * supplied as actors: dispatch (the scheduler), steward, stall PM, kept
 * landing, checker passes, boundary, ingestion, infra wait.
 *
 * Restart is the `prepare` decision: its guards read facts derived from
 * records at launch, so a relaunch and a fresh launch enter through one place.
 */
import { assign, fromPromise, setup } from "xstate";
import { sharedGuards, type FlowContext } from "./vocabulary";

/** Facts derived from records/tasks/holds; refreshed by every stage's output. */
export interface Facts {
  unreadableArtifacts: boolean;
  frontDue: boolean;
  boundaryOwed: boolean;
  gatingIncident: boolean;
  urgentSteer: boolean;
  iterationsLeft: boolean;
}
type StageOut = { next: "resumed" | "settled" | "drain"; facts?: Partial<Facts> };
type Ends = "done" | "blocked" | "stopped" | "infra";
interface Ctx extends FlowContext {
  facts: Facts;
  end?: Ends | "promote" | "limit";
}

const provided = <O, I = void>(name: string) =>
  fromPromise<O, I>(async () => {
    throw new Error(`kernel must provide "${name}"`);
  });
const out = (event: unknown) => (event as { output: StageOut }).output;
const ends = (event: unknown) => (event as { output: string }).output;

export const launch = setup({
  types: { context: {} as Ctx, input: {} as { facts: Facts }, events: {} as { type: "stop" } },
  actors: {
    pmRepair: provided<"repaired" | "blocked">("pmRepair"),
    ingestion: provided<"trivial" | "task" | "bigger" | "blocked">("ingestion"),
    boundary: provided<"waves" | Ends>("boundary"),
    dispatch: provided<"quiet" | "drained" | "promote" | "infra" | "cancelled" | "stop-file">("dispatch"),
    steward: provided<StageOut>("steward"),
    stallPm: provided<StageOut>("stallPm"),
    keptLand: provided<StageOut>("keptLand"),
    goalCheck: provided<StageOut>("goalCheck"),
    epicChecks: provided<StageOut>("epicChecks"),
    extraStep: provided<StageOut, { id: string }>("extraStep"),
    infraWait: provided<"retry" | "stop">("infraWait"),
  },
  guards: {
    ...sharedGuards,
    fact: ({ context }, p: { fact: keyof Facts }) => context.facts[p.fact],
    output: ({ event }, p: { is: string }) => {
      const o = (event as unknown as { output: unknown }).output;
      return (typeof o === "string" ? o : (o as StageOut).next) === p.is;
    },
  },
  actions: {
    refresh: assign({ facts: ({ context, event }) => ({ ...context.facts, ...out(event).facts }) }),
    end: assign({ end: (_, p: { end: Ctx["end"] }) => p.end }),
  },
}).createMachine({
  id: "launch",
  context: ({ input }) => ({ budgets: {}, stopping: false, facts: input.facts }),
  on: { stop: { actions: assign({ stopping: true }) } },
  initial: "prepare",
  states: {
    prepare: {
      always: [
        { guard: { type: "fact", params: { fact: "unreadableArtifacts" } }, target: "repair" },
        { guard: { type: "fact", params: { fact: "frontDue" } }, target: "front" },
        { guard: { type: "fact", params: { fact: "boundaryOwed" } }, target: "boundary" },
        { target: "waves" },
      ],
    },
    repair: {
      invoke: {
        src: "pmRepair",
        onDone: [
          { guard: { type: "output", params: { is: "blocked" } }, target: "blocked" },
          { target: "prepare", actions: assign({ facts: ({ context }) => ({ ...context.facts, unreadableArtifacts: false }) }) },
        ],
      },
    },
    front: {
      invoke: {
        src: "ingestion",
        onDone: [
          { guard: { type: "output", params: { is: "trivial" } }, target: "done" },
          { guard: { type: "output", params: { is: "task" } }, target: "waves" },
          { guard: { type: "output", params: { is: "blocked" } }, target: "blocked" },
          { target: "boundary" },
        ],
      },
    },
    boundary: {
      invoke: {
        src: "boundary",
        onDone: [
          { guard: { type: "output", params: { is: "waves" } }, target: "waves" },
          { guard: { type: "output", params: { is: "infra" } }, target: "infraWait" },
          { target: "ended", actions: assign({ end: ({ event }) => ends(event) as Ends }) },
        ],
      },
    },
    waves: {
      invoke: {
        src: "dispatch",
        onDone: [
          { guard: "stopping", target: "stopped" },
          { guard: { type: "output", params: { is: "quiet" } }, target: "waveEnd" },
          { guard: { type: "output", params: { is: "drained" } }, target: "nextIteration" },
          { guard: { type: "output", params: { is: "infra" } }, target: "infraWait" },
          { guard: { type: "output", params: { is: "promote" } }, target: "ended", actions: { type: "end", params: { end: "promote" } } },
          { target: "ended", actions: { type: "end", params: { end: "stopped" } } },
        ],
      },
    },
    /**
     * Locked order (see dispatch-end.ts:379). A confirmed gating incident
     * skips steward, kept landing and wave checks but not stall judgment.
     * Any stage that starts work returns to waves; `drain` ends the iteration.
     */
    waveEnd: {
      initial: "steward",
      states: {
        steward: {
          always: { guard: { type: "fact", params: { fact: "gatingIncident" } }, target: "stall" },
          invoke: { src: "steward", onDone: stage("stall") },
        },
        stall: { invoke: { src: "stallPm", onDone: stage("urgentAfterStall") } },
        urgentAfterStall: {
          always: [
            { guard: { type: "fact", params: { fact: "urgentSteer" } }, target: "#launch.nextIteration" },
            { guard: { type: "fact", params: { fact: "gatingIncident" } }, target: "urgentAfterWave" },
            { guard: "stopping", target: "#launch.stopped" },
            { target: "kept" },
          ],
        },
        kept: { invoke: { src: "keptLand", onDone: stage("goalCheck") } },
        goalCheck: { invoke: { src: "goalCheck", onDone: stage("epicChecks") } },
        epicChecks: { invoke: { src: "epicChecks", onDone: stage("extra") } },
        /** Config slot `waveEnd.extraSteps` (agent turns); empty by default. */
        extra: { always: "urgentAfterWave" },
        urgentAfterWave: { always: "#launch.nextIteration" },
      },
    },
    nextIteration: {
      always: [
        { guard: "stopping", target: "stopped" },
        { guard: { type: "fact", params: { fact: "iterationsLeft" } }, target: "boundary" },
        { target: "ended", actions: { type: "end", params: { end: "limit" } } },
      ],
    },
    infraWait: {
      invoke: { src: "infraWait", onDone: [{ guard: { type: "output", params: { is: "retry" } }, target: "prepare" }, { target: "stopped" }] },
    },
    done: { type: "final", entry: { type: "end", params: { end: "done" } } },
    blocked: { type: "final", entry: { type: "end", params: { end: "blocked" } } },
    stopped: { id: "stopped", type: "final", entry: assign({ end: ({ context }) => context.end ?? "stopped" }) },
    ended: { type: "final" },
  },
  output: ({ context }) => context.end,
});

/** A wave-end stage: work started -> back to waves; drain -> next iteration; else `next`. */
function stage(next: string) {
  return [
    { guard: { type: "output", params: { is: "resumed" } }, target: "#launch.waves", actions: "refresh" },
    { guard: { type: "output", params: { is: "drain" } }, target: "#launch.nextIteration", actions: "refresh" },
    { guard: "stopping", target: "#launch.stopped" },
    { target: next, actions: "refresh" },
  ] as const;
}
