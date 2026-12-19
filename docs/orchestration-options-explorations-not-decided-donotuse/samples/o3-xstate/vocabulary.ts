/**
 * The factory's shared flow vocabulary: the "base class" every protocol
 * machine is built from. XState v5 has no machine inheritance; a machine is
 * specialized with `machine.provide({ actors, guards, actions })`, and shared
 * structure comes from these transition builders.
 */

/** A named allowance: change requests, rereads, attempts, gate fixes. */
export interface Budget {
  used: number;
  max: number;
}
export type Budgets = Record<string, Budget>;

/** Every protocol context carries its budgets and the pending-STOP flag. */
export interface FlowContext {
  budgets: Budgets;
  stopping: boolean;
}

export function budgets(limits: Record<string, number>): Budgets {
  return Object.fromEntries(
    Object.entries(limits).map(([name, max]) => [name, { used: 0, max }]),
  );
}

export function charged(all: Budgets, name: string): Budgets {
  const budget = all[name];
  if (!budget) throw new Error(`unknown budget "${name}"`);
  return { ...all, [name]: { ...budget, used: budget.used + 1 } };
}

/** Guards every machine registers under the same names. */
export const sharedGuards = {
  stopping: ({ context }: { context: FlowContext }) => context.stopping,
  budgetLeft: ({ context }: { context: FlowContext }, p: { budget: string }) => {
    const budget = context.budgets[p.budget];
    return budget !== undefined && budget.used < budget.max;
  },
};

/**
 * Step-to-step edge. STOP never interrupts a running turn: it is taken only
 * between steps. Today this is five `hasStopFile` checks in `boundary.ts`
 * alone; here it is one rule applied by every builder.
 */
export function then(target: string, stopped = "#stopped") {
  return [{ guard: "stopping", target: stopped }, { target }];
}

/** Bounded return: within budget go back to `target` and charge it; else `spent`. */
export function boundedReturn(budget: string, target: string, spent: string) {
  return [
    {
      guard: { type: "budgetLeft", params: { budget } },
      target,
      actions: { type: "charge", params: { budget } },
    },
    { target: spent },
  ];
}
