/**
 * The PM ladder as one machine. Today four copies of this loop live in
 * `pm/ladder.ts:198`, `pm/routes/steer.ts:109`, `stall.ts:153` and
 * `plan-check.ts:312`. Each mode keeps its own turn, validator, commit and
 * rollback, supplied with `pmLadder.provide({ actors })`.
 */
import { assign, fromPromise, setup } from "xstate";

export interface Attempt {
  alias: string;
  mandate: "first" | "retry" | "escalated-first" | "escalated-retry";
}

/** What a mode's validator decides about one turn. */
export type Validation =
  | { kind: "accept"; value: unknown }
  /** Steer routes validated just before an infra stop commit, then stop. */
  | { kind: "acceptThenStop"; value: unknown }
  /** Rolled back; `exit` ends the ladder (infra stop, escalated question). */
  | { kind: "reject"; reasons: string[]; exit?: unknown };

export interface LadderOutput {
  status: "accepted" | "stopped" | "exit" | "exhausted" | "stop-file";
  value?: unknown;
  failure: string[];
}

/** Config `pm.ladder.attemptsPerTier` (today fixed at 2) over the `escalateTo` chain. */
export function attemptsFor(chain: string[], perTier: number): Attempt[] {
  return chain.flatMap((alias, tier) =>
    Array.from({ length: perTier }, (_, i) => ({
      alias,
      mandate: `${tier > 0 ? "escalated-" : ""}${i === 0 ? "first" : "retry"}` as Attempt["mandate"],
    })),
  );
}

interface Ctx {
  attempts: Attempt[];
  index: number;
  failure: string[];
  stopping: boolean;
  turn?: unknown;
  validation?: Validation;
  status?: LadderOutput["status"];
}

const missing = (name: string) =>
  fromPromise<never, unknown>(async () => {
    throw new Error(`PM mode must provide actor "${name}"`);
  });

export const pmLadder = setup({
  types: {
    input: {} as { attempts: Attempt[] },
    context: {} as Ctx,
    events: {} as { type: "stop" },
    output: {} as LadderOutput,
  },
  actors: {
    turn: missing("turn") as ReturnType<typeof fromPromise<unknown, { attempt: Attempt; failure: string[] }>>,
    validate: missing("validate") as ReturnType<typeof fromPromise<Validation, { turn: unknown; attempt: Attempt }>>,
    commit: missing("commit") as ReturnType<typeof fromPromise<void, Validation>>,
    rollback: missing("rollback") as ReturnType<typeof fromPromise<void, Validation>>,
  },
  guards: {
    stopping: ({ context }) => context.stopping,
    kind: ({ context }, p: { kind: Validation["kind"] }) => context.validation?.kind === p.kind,
    exits: ({ context }) => context.validation?.kind === "reject" && context.validation.exit !== undefined,
    moreAttempts: ({ context }) => context.index + 1 < context.attempts.length,
  },
}).createMachine({
  id: "pmLadder",
  context: ({ input }) => ({ attempts: input.attempts, index: 0, failure: [], stopping: false }),
  on: { stop: { actions: assign({ stopping: true }) } },
  initial: "attempt",
  states: {
    attempt: {
      always: { guard: "stopping", target: "stopFile" },
      invoke: {
        src: "turn",
        input: ({ context }) => ({ attempt: context.attempts[context.index]!, failure: context.failure }),
        onDone: { target: "validate", actions: assign({ turn: ({ event }) => event.output }) },
      },
    },
    validate: {
      invoke: {
        src: "validate",
        input: ({ context }) => ({ turn: context.turn, attempt: context.attempts[context.index]! }),
        onDone: { target: "route", actions: assign({ validation: ({ event }) => event.output }) },
      },
    },
    route: {
      always: [
        { guard: { type: "kind", params: { kind: "accept" } }, target: "commit" },
        { guard: { type: "kind", params: { kind: "acceptThenStop" } }, target: "commitThenStop" },
        { target: "rollback" },
      ],
    },
    commit: {
      invoke: { src: "commit", input: ({ context }) => context.validation!, onDone: "accepted" },
    },
    commitThenStop: {
      invoke: { src: "commit", input: ({ context }) => context.validation!, onDone: "stopped" },
    },
    rollback: {
      invoke: {
        src: "rollback",
        input: ({ context }) => context.validation!,
        onDone: [
          { guard: "exits", target: "exit" },
          {
            guard: "moreAttempts",
            target: "attempt",
            actions: assign({
              index: ({ context }) => context.index + 1,
              failure: ({ context }) => (context.validation as { reasons: string[] }).reasons,
            }),
          },
          {
            target: "exhausted",
            actions: assign({ failure: ({ context }) => (context.validation as { reasons: string[] }).reasons }),
          },
        ],
      },
    },
    accepted: { type: "final", entry: assign({ status: "accepted" as const }) },
    stopped: { type: "final", entry: assign({ status: "stopped" as const }) },
    exit: { type: "final", entry: assign({ status: "exit" as const }) },
    exhausted: { type: "final", entry: assign({ status: "exhausted" as const }) },
    stopFile: { type: "final", entry: assign({ status: "stop-file" as const }) },
  },
  output: ({ context }) => {
    const v = context.validation;
    return { status: context.status!, value: v?.kind === "reject" ? v.exit : v?.value, failure: context.failure };
  },
});
