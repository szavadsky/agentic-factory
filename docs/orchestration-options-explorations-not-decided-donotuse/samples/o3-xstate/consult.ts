/**
 * The architect consult compiled from `architecture.flows` (process config).
 * Today: `architect-flow.ts` runFlowSteps + `boundary-tail.ts` reviewOnePlan,
 * with STOP and infra checks repeated before each step.
 *
 * Built-in steps: `architect` (reports up -> owner turn -> settle -> directions
 * down), `planreview` (per changed plan: fresh read -> owner return, bounded
 * by `rereads`), `pm` (PM stage; ends the consult). Any other id is one agent
 * turn with its prompt/alias/session; its findings join the plan review.
 */
import { and, assign, fromPromise, setup } from "xstate";
import { budgets, charged, sharedGuards, then, type FlowContext } from "./vocabulary";

export interface ConsultStep {
  id: string;
  prompt?: string;
  alias?: string;
  session?: string;
}
export interface ConsultConfig {
  steps: ConsultStep[];
  /** New: owner answers after an edit get another fresh read (today 0). */
  rereads: number;
  /** Today `architectReturn: on-technical-concerns | never`. */
  returnOn: "technical" | "never";
}

type Decision = "continue" | "done" | "blocked";
interface Ctx extends FlowContext {
  decision: Decision;
  plans: string[];
  plan?: string;
  technical: string[];
  findings: string[];
  result?: Decision | "stopped" | "infra";
}

const provided = <O, I>(name: string) =>
  fromPromise<O, I>(async () => {
    throw new Error(`kernel must provide "${name}"`);
  });

const consultSetup = setup({
  types: {
    context: {} as Ctx,
    input: {} as { plans: string[]; rereads: number },
    events: {} as { type: "stop" },
  },
  actors: {
    reportsUp: provided<void, void>("reportsUp"),
    ownerTurn: provided<Decision, void>("ownerTurn"),
    directionsDown: provided<void, void>("directionsDown"),
    customTurn: provided<string[], ConsultStep>("customTurn"),
    readPlan: provided<{ technical: string[] }, { plan: string; carried: string[] }>("readPlan"),
    answerPlan: provided<{ edited: boolean }, { plan: string; technical: string[] }>("answerPlan"),
    pmStage: provided<Decision, void>("pmStage"),
  },
  guards: {
    ...sharedGuards,
    decided: ({ context }) => context.decision !== "continue",
    planLeft: ({ context }) => context.plans.length > 0,
    technical: ({ context }) => context.technical.length > 0,
    edited: ({ event }) => (event as unknown as { output: { edited: boolean } }).output.edited,
  },
  actions: {
    charge: assign(({ context }, p: { budget: string }) => ({ budgets: charged(context.budgets, p.budget) })),
    takePlan: assign(({ context }) => ({ plan: context.plans[0], plans: context.plans.slice(1) })),
    decide: assign({ decision: ({ event }) => (event as unknown as { output: Decision }).output }),
    keepTechnical: assign({ technical: ({ event }) => (event as unknown as { output: { technical: string[] } }).output.technical }),
    addFindings: assign({ findings: ({ context, event }) => [...context.findings, ...(event as unknown as { output: string[] }).output] }),
  },
});

/** One invoked turn. An infra stop ends the consult `infra` (boundary: blocked). */
const turn = (src: string, onDone: unknown, input?: unknown) => ({
  invoke: { src, ...(input ? { input } : {}), onDone, onError: "#infra" },
});

export function compileConsult(config: ConsultConfig) {
  const ids = config.steps.map((s) => s.id);
  const next = (i: number) => (i + 1 < ids.length ? `#consult.${ids[i + 1]}` : "#finish");
  const states: Record<string, unknown> = {};
  config.steps.forEach((step, i) => {
    if (step.id === "architect") {
      states.architect = {
        initial: "reports",
        states: {
          reports: turn("reportsUp", then("owner")),
          owner: turn("ownerTurn", { target: "settled", actions: "decide" }),
          settled: { always: [{ guard: "decided", target: "#finish" }, ...then("directions")] },
          directions: turn("directionsDown", then(next(i))),
        },
      };
    } else if (step.id === "planreview") {
      states.planreview = {
        initial: "next",
        states: {
          next: {
            always: [
              { guard: "stopping", target: "#stopped" },
              { guard: "planLeft", target: "read", actions: "takePlan" },
              { target: next(i) },
            ],
          },
          read: turn("readPlan", { target: "collected", actions: "keepTechnical" }, ({ context }: { context: Ctx }) => ({
            plan: context.plan,
            carried: context.findings,
          })),
          collected: {
            always: config.returnOn === "never" ? "next" : [{ guard: "technical", target: "answer" }, { target: "next" }],
          },
          answer: turn(
            "answerPlan",
            [
              {
                guard: and(["edited", { type: "budgetLeft", params: { budget: "rereads" } }]),
                target: "read",
                actions: { type: "charge", params: { budget: "rereads" } },
              },
              { target: "next" },
            ],
            ({ context }: { context: Ctx }) => ({ plan: context.plan, technical: context.technical }),
          ),
        },
      };
    } else if (step.id === "pm") {
      states.pm = turn("pmStage", { target: "#finish", actions: "decide" });
    } else {
      states[step.id] = turn(
        "customTurn",
        then(next(i)).map((edge) => ({ ...edge, actions: "addFindings" })),
        () => step,
      );
    }
  });
  return consultSetup.createMachine({
    id: "consult",
    context: ({ input }: { input: { plans: string[]; rereads: number } }) => ({
      budgets: budgets({ rereads: input.rereads }),
      stopping: false,
      decision: "continue",
      plans: input.plans,
      technical: [],
      findings: [],
    }),
    on: { stop: { actions: assign({ stopping: true }) } },
    initial: ids[0]!,
    states: {
      ...(states as object),
      finish: { id: "finish", type: "final", entry: assign({ result: ({ context }: { context: Ctx }) => context.decision }) },
      stopped: { id: "stopped", type: "final", entry: assign({ result: "stopped" as const }) },
      infra: { id: "infra", type: "final", entry: assign({ result: "infra" as const }) },
    },
    output: ({ context }: { context: Ctx }) => context.result,
  } as never);
}
