/**
 * One concern's disposition, folded from records (durable protocol: live and
 * relaunch read the same fold). Today the rules are spread over
 * `concern-dispositions.ts`, `concern-architect-turn.ts`, `pm/holds.ts`,
 * `concern-hold-release.ts`, `context-pack/funnel.ts` and `dispatch-holds.ts`.
 * The variant (ordinary vs gate) is input, not a second code path.
 */
import { assign, initialTransition, setup, transition, type AnyStateMachine, type EventFrom } from "xstate";

export type ConcernEvent =
  | { type: "raised"; seq: number }
  | { type: "pm.tracked"; slug: string; seq: number }
  | { type: "pm.held"; seq: number }
  | { type: "pm.closed"; seq: number }
  | { type: "reply.agreed"; seq: number }
  | { type: "referred"; to: "checker" | "architect" | "owner"; seq: number }
  | { type: "shown"; audience: string; seq: number }
  | { type: "architect.addressed"; seq: number }
  | { type: "owner.answered"; seq: number }
  | { type: "task.merged"; slug: string; seq: number }
  | { type: "gate.green"; seq: number }
  | { type: "gate.red"; seq: number };

interface Ctx {
  gate: boolean;
  raisedSeq: number;
  closedSeq: number;
  slug?: string;
  shown: Record<string, number>;
}

export const concern = setup({
  types: { context: {} as Ctx, input: {} as { gate: boolean }, events: {} as ConcernEvent },
  guards: {
    gate: ({ context }) => context.gate,
    ordinary: ({ context }) => !context.gate,
    newEvidence: ({ context, event }) => event.seq > context.closedSeq,
    ownFix: ({ context, event }) => event.type === "task.merged" && event.slug === context.slug,
  },
  actions: { close: assign({ closedSeq: ({ event }) => event.seq }) },
}).createMachine({
  id: "concern",
  context: ({ input }) => ({ gate: input.gate, raisedSeq: 0, closedSeq: 0, shown: {} }),
  on: {
    shown: { actions: assign({ shown: ({ context, event }) => ({ ...context.shown, [event.audience]: event.seq }) }) },
  },
  initial: "open",
  states: {
    open: {
      entry: assign({ raisedSeq: ({ context, event }) => Math.max(context.raisedSeq, "seq" in event ? event.seq : 0) }),
      on: {
        raised: { actions: assign({ raisedSeq: ({ event }) => event.seq }) },
        "gate.green": { guard: "gate", target: "closed.resolved", actions: "close" },
        "task.merged": { guard: "ownFix", target: "closed.resolved", actions: "close" },
      },
      initial: "unjudged",
      states: {
        /** Only the lower authority may judge it; no referral from here (7b6306855). */
        unjudged: {
          on: {
            "pm.tracked": { target: "tracked", actions: assign({ slug: ({ event }) => event.slug }) },
            "pm.held": "held",
            "pm.closed": { target: "#concern.closed.dismissed", actions: "close" },
          },
        },
        held: { on: { "pm.tracked": { target: "tracked", actions: assign({ slug: ({ event }) => event.slug }) }, referred: "#concern.open.referred" } },
        tracked: {
          on: {
            "reply.agreed": { target: "#concern.closed.dismissed", actions: "close" },
            referred: "#concern.open.referred",
          },
        },
        referred: {
          on: {
            /** Seeing a failing gate is not resolving it (e21d2423a). */
            "architect.addressed": { guard: "ordinary", target: "#concern.closed.addressed", actions: "close" },
            "owner.answered": { target: "#concern.closed.addressed", actions: "close" },
          },
        },
      },
    },
    closed: {
      on: {
        /** A fresh raise reopens; an identical old raise does not (c231bdef1). */
        raised: { guard: "newEvidence", target: "open", actions: assign({ raisedSeq: ({ event }) => event.seq }) },
        "gate.red": { guard: "gate", target: "open", actions: assign({ raisedSeq: ({ event }) => event.seq }) },
      },
      initial: "resolved",
      states: { resolved: {}, dismissed: {}, addressed: {} },
    },
  },
});

/** Durable protocols are folds: the same function serves live dispatch and relaunch. */
export function fold<M extends AnyStateMachine>(machine: M, input: unknown, events: EventFrom<M>[]) {
  let [snapshot] = initialTransition(machine, input as never);
  for (const event of events) [snapshot] = transition(machine, snapshot, event);
  return snapshot;
}

/** Pack rule (b829ae23c): show again only after a raise newer than the last showing. */
export function freshFor(snapshot: ReturnType<typeof fold>, audience: string): boolean {
  const ctx = snapshot.context as Ctx;
  return snapshot.matches("open") && ctx.raisedSeq > (ctx.shown[audience] ?? 0);
}
